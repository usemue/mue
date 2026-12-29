// The Slack adapter (ADR 0016), in mue-server's process: a transport between Slack and the connector core. It
// decides nothing. It hands each Slack message to `core.inbound` and carries out the answer (a reply in the thread, a
// private link prompt, a reaction and a reference in the home channel), and it posts what the outbox gives it.
// - HTTP Mode (primary): Slack posts each app's events and `/mue` to `/connectors/slack/events/<app>`; installs come
//   back to `/connectors/slack/oauth/<app>`. With a configuration token, Mue creates and updates each app from its
//   manifest, so nobody pastes a bot's tokens.
// - Socket Mode (fallback, behind NAT): an app whose secret has an `app_token` connects out; its frames go to the same
//   handler.
// All of its state is the one `SlackAdapter` object: apps, sockets, the name cache, channels waiting out a rate limit.
import type { ConnectorApp } from "../../domain/config.ts";
import { active } from "../../server/config.ts";
import { linkCode, unlinkOutside } from "../../server/connector-links.ts";
import { Later, linkedMember, newDmConversation, sessionLock, Undeliverable, type Adapter, type AppSetup, type ConnectorCore, type InboundAnswer, type InboundMessage, type OutboxItem } from "../../server/connectors.ts";
import type { Ctx } from "../../server/context.ts";
import { serverSecret, setServerSecret } from "../../server/secrets.ts";
import { botScopes, checkInstallState, conversationOf, DM_SCOPE, idTokenUser, installState, manifest, manifestHash, mentions, spoken, toInbound, toMrkdwn, tsBefore, verifySlack, type SlackMessageEvent } from "./slack.ts";

export const NAME = "slack";

export interface SlackOptions {
  /** Slack's Web API, its OAuth install page and its "Sign in with Slack" page (a mock in tests). */
  api?: string;
  authorize?: string;
  signIn?: string;
}

/** What an app's secret holds (JSON): Mue writes what Slack hands it; an admin adds `app_token` for Socket Mode. */
interface Creds {
  app_id?: string; client_id?: string; client_secret?: string; signing_secret?: string;
  bot_token?: string; team_id?: string; app_token?: string; manifest_hash?: string;
  /** The bot scopes its last install granted, comma-separated: turning `dm` on asks for one more, granted on an install again. */
  scope?: string | undefined;
}

interface AppRun {
  cfg: ConnectorApp;
  /** The secret's value it started with: a new one restarts it. */
  raw: string | null;
  creds: Creds;
  bot?: string;
  team?: string;
  state: "starting" | "needs_app" | "needs_install" | "ready" | "connecting" | "error" | "stopped";
  error?: string;
  retryAt?: number;
  retryMs?: number;
  /**
   * Its manifest update failed (the configuration token's failure, not the bot's): it runs on as it is, this shown in
   * Ops. Tried again at `at`; never, when Slack refused the token: a new token value tries it again.
   */
  update?: { error: string; at?: number; ms?: number };
  ws?: WebSocket;
}

class SlackError extends Error {
  constructor(readonly code: string, readonly retryAfter = 0) {
    super(code);
  }
}

/** Slack's answers that the token a call used is gone (revoked, expired, uninstalled). Whose token decides what follows. */
const TOKEN_GONE = new Set(["invalid_auth", "token_revoked", "token_expired", "account_inactive", "not_authed"]);
/** Slack's answers to a post that no retry changes: the post is recorded as failed and passed (ADR 0016). */
const FOR_GOOD = new Set([...TOKEN_GONE, "channel_not_found", "not_in_channel", "is_archived", "msg_too_long", "no_text", "thread_not_found", "cannot_reply_to_message",
  "restricted_action", "restricted_action_thread_locked", "restricted_action_read_only_channel", "restricted_action_thread_only_channel",
  "restricted_action_non_threadable_channel", "posting_to_channel_denied", "team_access_not_granted", "missing_scope"]);
/** Slack's answers that it is down: like no answer, the whole connector waits. */
const SLACK_DOWN = new Set(["internal_error", "fatal_error", "service_unavailable", "request_timeout"]);
/** The configuration token refused (`invalid_refresh_token`: on its rotation). */
const CONFIG_GONE = new Set([...TOKEN_GONE, "invalid_refresh_token"]);
const refusedToken = (code: string) => `Slack refused its bot token (${code}): install it again`;
const refusedConfig = (code: string) => `Slack refused the configuration token (${code}): store a new one`;
/** Tries of a post Slack answers with a code not known here, its line waiting longer each time, before it fails. */
const UNKNOWN_TRIES = 5;
const UNKNOWN_MS = 30_000;
const SLACK_MAX = 39_000;
const CALLS_AT_ONCE = 4;
const CALL_MS = 10_000;
const HISTORY = 50;
const SEEN_MS = 60_000;

const parse = (raw: string | null): Creds => {
  try {
    const v = raw ? JSON.parse(raw) : {};
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
};
const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const page = (text: string, status = 200) => new Response(`<!doctype html><meta charset="utf-8"><title>Mue</title><p>${esc(text)}</p>`, { status, headers: { "content-type": "text/html; charset=utf-8" } });

export class SlackAdapter implements Adapter {
  private readonly apps = new Map<string, AppRun>();
  /** Display names by `team:user` (`users.info`). */
  private readonly names = new Map<string, string>();
  /** `app:channel` → until when Slack asked it to wait. */
  private readonly paused = new Map<string, number>();
  /** Posts Slack answered with a code not known here, by message: how often. */
  private readonly unknown = new Map<string, number>();
  /** Events taken in or being taken, by app and message: Slack's second copy (message and app_mention, a retry) shares the first's outcome. */
  private readonly seen = new Map<string, Promise<void>>();
  /** One outside thread's messages in order; threads in parallel. */
  private readonly queues = new Map<string, Promise<void>>();
  private calls = 0;
  private readonly callQueue: (() => void)[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private syncing: Promise<void> | null = null;
  /** The connector's `config_token` secret, as of the last sync. */
  private tokenSecret: string | undefined;
  /** That secret's value as of the last sync: a new one starts the apps waiting for it. */
  private tokenValue: string | null | undefined;
  /** Workspaces with at least one linked account, as of the last sync. */
  private linked: string[] = [];
  private readonly api: string;
  private readonly authorize: string;
  private readonly signInPage: string;

  constructor(private readonly ctx: Ctx, private readonly core: ConnectorCore, opts: SlackOptions = {}) {
    this.api = (opts.api ?? process.env["MUE_SLACK_API"] ?? "https://slack.com/api").replace(/\/$/, "");
    this.authorize = opts.authorize ?? process.env["MUE_SLACK_AUTHORIZE"] ?? "https://slack.com/oauth/v2/authorize";
    this.signInPage = opts.signIn ?? process.env["MUE_SLACK_SIGN_IN"] ?? "https://slack.com/openid/connect/authorize";
  }

  /**
   * Follow the configuration: apps start, change and stop with it (every 10 s). Registered with the core once the first
   * sync has started every app, so the outbox never meets an app it does not know yet.
   */
  async start(): Promise<void> {
    await this.sync();
    this.core.register(NAME, this);
    this.timer = setInterval(() => void this.sync(), 10_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    for (const a of this.apps.values()) this.halt(a);
    this.apps.clear();
  }

  /** Start apps that are new or whose secret or binding changed, retry failed ones when due, stop removed ones. */
  sync(): Promise<void> {
    this.syncing ??= (async () => {
      const c = (await active(this.ctx)).connectors.get(NAME);
      this.tokenSecret = c?.config_token;
      const tokenValue = c?.config_token ? await serverSecret(this.ctx, c.config_token) : null;
      const newToken = !!tokenValue && tokenValue !== this.tokenValue;
      this.tokenValue = tokenValue;
      this.linked = (await this.ctx.sql<{ team: string }[]>`select distinct workspace team from connector_identities where connector = ${NAME}`).map((r) => r.team);
      for (const [name, a] of this.apps) if (!c?.apps.has(name)) { this.halt(a); this.apps.delete(name); }
      await Promise.all([...(c?.apps.values() ?? [])].map(async (cfg) => {
        const raw = await serverSecret(this.ctx, cfg.secret);
        const a = this.apps.get(cfg.name);
        const due = (a?.state === "error" && (a.retryAt ?? 0) <= Date.now()) || (a?.state === "needs_app" && newToken);
        if (a && a.raw === raw && JSON.stringify(a.cfg) === JSON.stringify(cfg) && !due) {
          // A failed manifest update is tried again in place: the app goes on posting meanwhile.
          if (a.update && (newToken || (a.update.at ?? Infinity) <= Date.now())) await this.provisioned(a);
          return;
        }
        if (a) this.halt(a);
        const run: AppRun = { cfg, raw, creds: parse(raw), state: "starting", ...(due ? { retryMs: a.retryMs } : {}) };
        this.apps.set(cfg.name, run);
        await this.startApp(run);
      }));
    })().catch((e) => console.error("[slack] sync", e)).finally(() => { this.syncing = null; });
    return this.syncing;
  }

  private halt(a: AppRun): void {
    a.state = "stopped";
    const ws = a.ws;
    delete a.ws;
    ws?.close();
  }

  private async startApp(a: AppRun): Promise<void> {
    try {
      if (!(await this.provisioned(a))) return;
      if (!a.creds.bot_token) {
        a.state = a.creds.client_id ? "needs_install" : "needs_app";
        return;
      }
      const who = await this.call<{ user_id: string; team_id: string }>("auth.test", a.creds.bot_token);
      if (a.state === "stopped") return;
      a.bot = who.user_id;
      a.team = who.team_id;
      delete a.retryMs;
      delete a.error;
      if (a.creds.app_token) this.connect(a);
      else a.state = "ready";
    } catch (e) {
      // A refused bot token (`auth.test`; `provisioned` takes the configuration token's) is a state of the app, not a
      // passing failure: it waits for an install (a new secret).
      if (e instanceof SlackError && TOKEN_GONE.has(e.code)) {
        a.state = "needs_install";
        a.error = refusedToken(e.code);
        return;
      }
      // Slack or the network failing at start: tried again by `sync`, waiting longer each time.
      a.state = "error";
      a.error = (e as Error).message.slice(0, 200);
      a.retryMs = Math.min((a.retryMs ?? 5_000) * 2, 5 * 60_000);
      a.retryAt = Date.now() + a.retryMs;
    }
  }

  // ---- provisioning: apps from their manifests, with the workspace's configuration token ---------------------------

  /**
   * `provision`, its failure the configuration token's, never the bot's. An app Slack has already runs on as it is,
   * the failure shown in Ops (`update`). One with none waits for a new token value when Slack refused the token
   * (`needs_app`: false); any other failure is thrown, for `startApp` to retry.
   */
  private async provisioned(a: AppRun): Promise<boolean> {
    try {
      await this.provision(a);
      delete a.update;
      return true;
    } catch (e) {
      const refused = e instanceof SlackError && CONFIG_GONE.has(e.code);
      const error = refused ? refusedConfig((e as SlackError).code) : `Updating the Slack app failed: ${(e as Error).message}`.slice(0, 200);
      if (!a.creds.client_id) {
        if (!refused) throw e;
        a.state = "needs_app";
        a.error = error;
        return false;
      }
      const ms = Math.min((a.update?.ms ?? 5_000) * 2, 5 * 60_000);
      a.update = { error, ...(refused ? {} : { ms, at: Date.now() + ms }) };
      return true;
    }
  }

  private manifestOf(a: AppRun) {
    const about = a.cfg.dm ? `Mue lead kind ${a.cfg.kind}: message it directly for your own, or mention it in a thread to start one.`
      : a.cfg.kind ? `Mue lead kind ${a.cfg.kind}: mention it in a thread to start one.` : `Mue lead for ${a.cfg.project}: talk to it in its home channel, or mention it anywhere.`;
    return manifest(a.cfg.name, about, this.ctx.publicUrl, !!a.creds.app_token, !!a.cfg.dm);
  }

  /**
   * Create the app from its manifest when it has none, or update it when its manifest changed. Under a lock, reading
   * the secret again inside it, so two nodes never create one app twice nor spend one refresh token twice.
   */
  private async provision(a: AppRun): Promise<void> {
    const tokenSecret = (await active(this.ctx)).connectors.get(NAME)?.config_token;
    const want = manifestHash(this.manifestOf(a));
    if (!tokenSecret || (a.creds.client_id && (!a.creds.app_id || a.creds.manifest_hash === want))) return;
    await sessionLock(this.ctx, `slack-provision`, 20_000, async () => {
      a.raw = await serverSecret(this.ctx, a.cfg.secret);
      a.creds = parse(a.raw);
      const m = this.manifestOf(a);
      if (a.creds.client_id && (!a.creds.app_id || a.creds.manifest_hash === manifestHash(m))) return;
      const token = await this.configToken(tokenSecret);
      if (!token) return;
      if (!a.creds.client_id) {
        const r = await this.call<{ app_id: string; credentials: { client_id: string; client_secret: string; signing_secret: string } }>("apps.manifest.create", token, { manifest: JSON.stringify(m) });
        await this.keep(a, { app_id: r.app_id, ...r.credentials, manifest_hash: manifestHash(m) });
      } else {
        await this.call("apps.manifest.update", token, { app_id: a.creds.app_id!, manifest: JSON.stringify(m) });
        await this.keep(a, { manifest_hash: manifestHash(m) });
      }
    });
  }

  /**
   * An access token from the stored configuration token: the one held while it has 5 minutes left, else a rotation,
   * whose new refresh token is stored before anything else (Slack spends the old one).
   */
  private async configToken(secret: string): Promise<string | null> {
    const raw = await serverSecret(this.ctx, secret);
    const held: { refresh_token?: string | undefined; token?: string; exp?: number } = raw?.trim().startsWith("{") ? (parse(raw) as Record<string, never>) : { refresh_token: raw?.trim() };
    if (held.token && Number(held.exp) * 1000 > Date.now() + 5 * 60_000) return held.token;
    if (!held.refresh_token) return null;
    const r = await this.call<{ token: string; refresh_token: string; exp: number }>("tooling.tokens.rotate", null, { refresh_token: held.refresh_token });
    await setServerSecret(this.ctx, secret, JSON.stringify({ refresh_token: r.refresh_token, token: r.token, exp: r.exp }), NAME);
    return r.token;
  }

  /** Merge what Slack handed over into the app's secret (never another app's), and keep running with it. */
  private async keep(a: AppRun, values: Creds): Promise<void> {
    const creds = { ...parse(await serverSecret(this.ctx, a.cfg.secret)), ...values };
    a.raw = JSON.stringify(creds);
    a.creds = creds;
    await setServerSecret(this.ctx, a.cfg.secret, a.raw, NAME);
  }

  private redirect = (app: string) => `${this.ctx.publicUrl.replace(/\/$/, "")}/connectors/slack/oauth/${app}`;

  private installUrl(a: AppRun): string | undefined {
    const { client_id, client_secret } = a.creds;
    if (!client_id || !client_secret) return undefined;
    const q = new URLSearchParams({ client_id, scope: botScopes(!!a.cfg.dm).join(","), redirect_uri: this.redirect(a.cfg.name), state: installState(a.cfg.name, client_secret) });
    return `${this.authorize}?${q}`;
  }

  /** `GET /connectors/slack/oauth/<app>`: Slack's install redirect, with the code exchanged for the bot token. */
  async oauth(app: string, query: Record<string, string>): Promise<Response> {
    const a = this.apps.get(app);
    const { client_id, client_secret } = a?.creds ?? {};
    if (!a || !client_id || !client_secret || !query["code"] || !checkInstallState(query["state"] ?? "", app, client_secret)) return page("This install link is not valid, or older than an hour. Start again from Mue (Ops, Connectors).", 400);
    try {
      const r = await this.call<{ access_token: string; scope?: string; team: { id: string } }>("oauth.v2.access", null, { client_id, client_secret, code: query["code"], redirect_uri: this.redirect(app) });
      // An app installed in one workspace stays there: an install link opened in another changes nothing.
      if (a.creds.team_id && a.creds.team_id !== r.team.id) return page("This app is installed in another Slack workspace already.", 409);
      await this.keep(a, { bot_token: r.access_token, team_id: r.team.id, scope: r.scope });
      await this.startApp(a);
      return page(`@${app} is installed. ${a.cfg.dm ? "Message it directly, or mention it in Slack," : "Mention it in Slack"} to talk to its lead. You can close this tab.`);
    } catch (e) {
      return page(`Slack refused the install (${(e as Error).message}). Try again from Mue.`, 502);
    }
  }

  // ---- linking (the core's /connectors/slack/link routes) ----------------------------------------------------------

  async signInUrl(app: string, state: string, callback: string): Promise<string> {
    const a = this.apps.get(app);
    if (!a?.creds.client_id) throw new Error(`${app} has no Slack app yet`);
    const q = new URLSearchParams({ response_type: "code", scope: "openid", client_id: a.creds.client_id, state, redirect_uri: callback, ...(a.team ? { team: a.team } : {}) });
    return `${this.signInPage}?${q}`;
  }

  async signedIn(app: string, query: Record<string, string>, callback: string): Promise<{ workspace: string; user: string } | null> {
    const a = this.apps.get(app);
    if (!a?.creds.client_id || !a.creds.client_secret || !query["code"]) return null;
    const r = await this.call<{ id_token: string }>("openid.connect.token", null, { client_id: a.creds.client_id, client_secret: a.creds.client_secret, code: query["code"], redirect_uri: callback });
    const who = idTokenUser(r.id_token);
    return who ? { workspace: who.team, user: who.user } : null;
  }

  // ---- Slack's Web API ---------------------------------------------------------------------------------------------

  /** One Web API call: at most CALLS_AT_ONCE on this node, each within CALL_MS. A 429 throws with its Retry-After. */
  private async call<T = Record<string, unknown>>(method: string, token: string | null, args: Record<string, string | undefined> = {}): Promise<T> {
    if (this.calls >= CALLS_AT_ONCE) await new Promise<void>((go) => this.callQueue.push(go));
    else this.calls++;
    try {
      const body = new URLSearchParams(Object.entries(args).filter((x): x is [string, string] => x[1] !== undefined));
      const res = await fetch(`${this.api}/${method}`, {
        method: "POST", body, signal: AbortSignal.timeout(CALL_MS),
        headers: { "content-type": "application/x-www-form-urlencoded", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      });
      if (res.status === 429) throw new SlackError("ratelimited", Number(res.headers.get("retry-after")) || 1);
      // No answer from Slack (a proxy's page, an outage) is the transport's failure, not one of Slack's codes.
      const out = (await res.json().catch(() => null)) as { ok: boolean; error?: string } | null;
      if (!out) throw new Error(`Slack answered HTTP ${res.status}`);
      if (!out.ok) throw new SlackError(out.error ?? "unknown_error");
      return out as T;
    } finally {
      const next = this.callQueue.shift();
      if (next) next();
      else this.calls--;
    }
  }

  private async nameOf(a: AppRun, user: string): Promise<string | undefined> {
    const key = `${a.team}:${user}`;
    if (this.names.has(key)) return this.names.get(key);
    if (this.names.size > 10_000) this.names.clear();
    const r = await this.call<{ user: { name?: string; real_name?: string; profile?: { display_name?: string; real_name?: string } } }>("users.info", a.creds.bot_token!, { user }).catch(() => null);
    const n = r ? r.user.profile?.display_name || r.user.profile?.real_name || r.user.real_name || r.user.name : undefined;
    if (n) this.names.set(key, n);
    return n;
  }

  private known = (a: AppRun) => (id: string) => this.names.get(`${a.team}:${id}`);

  // ---- in: the same handler for HTTP Mode and Socket Mode ---------------------------------------------------------

  /** `POST /connectors/slack/events/<app>`: signed with the app's signing secret. 200 once taken in; else Slack sends it again. */
  async events(app: string, headers: Headers, body: string): Promise<Response> {
    const a = this.apps.get(app);
    // Slack checks the request URL while `apps.manifest.create` runs, before Mue holds the signing secret it hands
    // back: an app with none yet answers that check, and nothing else.
    if (a && !a.creds.signing_secret && !headers.get("content-type")?.includes("application/x-www-form-urlencoded")) {
      const check = (() => { try { return JSON.parse(body) as { type?: unknown; challenge?: unknown }; } catch { return null; } })();
      if (check?.type === "url_verification" && typeof check.challenge === "string") return Response.json({ challenge: check.challenge });
    }
    if (!a?.creds.signing_secret || !verifySlack(a.creds.signing_secret, headers, body)) return new Response("bad signature", { status: 401 });
    if (headers.get("content-type")?.includes("application/x-www-form-urlencoded")) {
      return Response.json(await this.command(a, Object.fromEntries(new URLSearchParams(body))));
    }
    let payload: { type?: string; challenge?: string };
    try {
      payload = JSON.parse(body);
    } catch {
      return new Response("not JSON", { status: 400 });
    }
    if (payload.type === "url_verification") return Response.json({ challenge: payload.challenge });
    if (!a.bot) return new Response("not ready", { status: 503 });
    return this.onPayload(a, payload).then(() => new Response(""), (e) => {
      console.error(`[slack] ${app}: not taken in, Slack sends it again: ${(e as Error).message}`);
      return new Response("retry", { status: 503 });
    });
  }

  /** `/mue link` (or nothing), `/mue unlink`, `/mue help`, and `/mue new` in a DM (ADR 0026): answered to the person alone. */
  private async command(a: AppRun, f: Record<string, string>): Promise<{ response_type: "ephemeral"; text: string }> {
    const say = (text: string) => ({ response_type: "ephemeral" as const, text });
    const team = f["team_id"] ?? "";
    const user = f["user_id"] ?? "";
    if (!team || !user || (a.team && team !== a.team)) return say("This app is not set up for this workspace.");
    const word = (f["text"] ?? "").trim().toLowerCase();
    if (word === "unlink") {
      return say((await unlinkOutside(this.ctx, NAME, team, user)) ? "Your Slack account is no longer linked to Mue." : "Your Slack account was not linked to Mue.");
    }
    if (word === "help") {
      // Slack hands `/mue` to whichever app was installed last, so what any of them takes is said, not only this one's.
      const dms = [...(await active(this.ctx)).connectors.get(NAME)?.apps.values() ?? []].filter((x) => x.dm).map((x) => `@${x.name}`);
      return say("`/mue link` links your Slack account to Mue (only linked people direct its leads); `/mue unlink` undoes it."
        + (dms.length ? ` Message ${dms.join(" or ")} directly for a conversation of your own; \`/mue new\` in that DM ends it, and your next message there starts a new one.` : ""));
    }
    // The slash command arrives with the DM's channel: the core concludes the sender's live instance there.
    if (word === "new") return say(await newDmConversation(this.ctx, NAME, { workspace: team, channel: f["channel_id"] ?? "", user }));
    const member = await linkedMember(this.ctx.sql, NAME, team, user);
    if (member) return say(`Your Slack account is linked to @${(await active(this.ctx)).members.get(member)?.handle ?? member} in Mue. \`/mue unlink\` undoes it.`);
    const url = await linkCode(this.ctx, NAME, { app: a.cfg.name, workspace: team, user, user_name: (await this.nameOf(a, user)) ?? f["user_name"] ?? null });
    return say(url ? linkPrompt(url) : "You already have links to link your account: use one I sent you, or wait 15 minutes for a new one.");
  }

  /** An Events API body, from either mode: only event callbacks of the app's own workspace. */
  private onPayload(a: AppRun, payload: { type?: string; team_id?: string; event?: SlackMessageEvent }): Promise<void> {
    if (payload?.type !== "event_callback" || !payload.team_id || payload.team_id !== a.team) return Promise.resolve();
    const ev = payload.event;
    if (!spoken(ev) || ev.user === a.bot) return Promise.resolve();
    const key = `${a.cfg.name}:${ev.channel}:${ev.ts}`;
    const known = this.seen.get(key);
    if (known) return known;
    const thread = `${a.cfg.name}:${ev.channel}:${conversationOf(ev)}`;
    const work = (this.queues.get(thread) ?? Promise.resolve()).then(() => this.handle(a, ev), () => this.handle(a, ev));
    this.queues.set(thread, work);
    this.seen.set(key, work);
    const done = () => { if (this.queues.get(thread) === work) this.queues.delete(thread); };
    // Kept a minute once it succeeded; a failure is forgotten at once, so Slack's redelivery tries again.
    work.then(() => { done(); setTimeout(() => this.seen.delete(key), SEEN_MS).unref?.(); }, () => { done(); this.seen.delete(key); });
    return work;
  }

  private async handle(a: AppRun, ev: SlackMessageEvent & { user: string }): Promise<void> {
    const named = mentions(ev.text, a.bot!);
    const standing = a.cfg.project !== undefined;
    // A standing lead hears only its home channel, and mentions elsewhere.
    if (standing && ev.channel !== a.cfg.home_channel && !named) return;
    for (const id of new Set([ev.user, ...[...(ev.text ?? "").matchAll(/<@([UW][A-Z0-9]+)>/g)].map((x) => x[1]!)])) await this.nameOf(a, id);
    const m = toInbound(a.cfg.name, a.team!, a.bot!, ev, this.known(a));
    if (standing && ev.channel !== a.cfg.home_channel) {
      m.link = (await this.call<{ permalink: string }>("chat.getPermalink", a.creds.bot_token!, { channel: ev.channel, message_ts: ev.ts }).catch(() => null))?.permalink ?? null;
    }
    let answer = await this.core.inbound(NAME, m);
    if (answer.action === "need_history") answer = await this.core.inbound(NAME, { ...m, history: await this.history(a, m) });
    // Taken in: Slack gets its answer now, and what the core answered is done after.
    void this.carryOut(a, m, answer);
  }

  /** What the core answered, done in Slack. A failure here is logged: the message itself was taken in. */
  private async carryOut(a: AppRun, m: InboundMessage, answer: InboundAnswer): Promise<void> {
    const token = a.creds.bot_token!;
    // A DM is answered at its top level: its conversation is the whole DM, and `thread` is its channel.
    const inThread = m.dm ? {} : { thread_ts: m.thread };
    // It is private already, and an ephemeral message is lost unless the person is active in Slack just then.
    const privately = (text: string) => m.dm ? this.call("chat.postMessage", token, { channel: m.channel, text, unfurl_links: "false" })
      : this.call("chat.postEphemeral", token, { channel: m.channel, user: m.user, text, ...(m.top_level ? {} : inThread) });
    try {
      if (answer.action === "started" && !answer.repeat) {
        await this.call("chat.postMessage", token, { channel: m.channel, ...inThread, text: `On it: *${toMrkdwn(answer.title)}* (${answer.url})`, unfurl_links: "false" });
        const own = answer.own_agent;
        if (own?.needs === "setup") await privately(`Your assistant is @${own.handle}, your own agent on your own machine. That machine is not connected, so your messages wait. Paste this into Claude Code, Codex or another coding agent on the machine it should run on:\n\`\`\`\n${own.setup_prompt}\n\`\`\`\nThen approve the link it gives you. No coding agent there? Set it up by hand: ${own.url}${own.hosting ? `\nNo machine that can stay on? Ask for a hosted assistant there instead: ${own.url}` : ""}`);
        else if (own) await privately(`Your assistant is @${own.handle}, your own agent on your own machine. It is connected; choose what it runs, and it answers: ${own.url}`);
      } else if (answer.action === "needs_link") {
        await privately(linkPrompt(answer.url));
      } else if (answer.action === "refused") {
        await privately(`Mue did not take this: ${answer.text}`);
      } else if (answer.action === "forwarded") {
        await this.call("reactions.add", token, { channel: m.channel, timestamp: m.id, name: answer.react }).catch((e) => { if ((e as SlackError).code !== "already_reacted") throw e; });
        // One line from our bot (so it is never taken in again); the lead's reply lands beneath it.
        const said = m.text.replace(/\s+/g, " ").slice(0, 120);
        const where = m.link ? `<${m.link}|in <#${m.channel}>>` : `in <#${m.channel}>`;
        await this.call("chat.postMessage", token, { channel: answer.home_channel, text: `:${answer.react}: ${toMrkdwn(m.user_name ?? m.user)} asked ${where}: “${toMrkdwn(said)}${m.text.length > 120 ? "…" : ""}”`, unfurl_links: "false" });
      }
    } catch (e) {
      console.error(`[slack] ${a.cfg.name}: ${answer.action} in ${m.channel}: ${(e as Error).message}`);
    }
  }

  /** The thread's other messages, oldest first: the last HISTORY of at most 5 pages. Throws if unreadable (Slack sends it again). */
  private async history(a: AppRun, m: InboundMessage): Promise<NonNullable<InboundMessage["history"]>> {
    const all: SlackMessageEvent[] = [];
    let cursor = "";
    for (let p = 0; p < 5; p++) {
      const r = await this.call<{ messages: SlackMessageEvent[]; response_metadata?: { next_cursor?: string } }>("conversations.replies", a.creds.bot_token!, { channel: m.channel, ts: m.thread, limit: "100", ...(cursor ? { cursor } : {}) });
      all.push(...r.messages);
      cursor = r.response_metadata?.next_cursor ?? "";
      if (!cursor) break;
    }
    const earlier = all.map((x) => ({ ...x, type: "message", channel: m.channel })).filter((x) => spoken(x) && x.ts !== m.id)
      .sort((x, y) => (tsBefore(x.ts, y.ts) ? -1 : 1)).slice(-HISTORY) as (SlackMessageEvent & { user: string })[];
    for (const x of earlier) await this.nameOf(a, x.user);
    return earlier.map((x) => {
      const i = toInbound(a.cfg.name, a.team!, a.bot!, x, this.known(a));
      return { id: i.id, user: i.user, user_name: i.user_name ?? null, text: i.text };
    });
  }

  // ---- Socket Mode: the fallback, into the same handler -------------------------------------------------------------

  /** Open a connection; once it is open the app's earlier one closes, so a move never drops events. Backs off to 30 s. */
  private connect(a: AppRun, attempt = 0): void {
    const retry = () => { if (a.state !== "stopped") setTimeout(() => this.connect(a, attempt + 1), Math.min(30_000, 1000 * 2 ** attempt)).unref?.(); };
    if (a.state === "stopped" || !a.creds.app_token) return;
    if (!a.ws) a.state = "connecting";
    void this.call<{ url: string }>("apps.connections.open", a.creds.app_token).then(({ url }) => {
      if (a.state === "stopped") return;
      const ws = new WebSocket(url);
      ws.onopen = () => {
        if (a.state === "stopped") return ws.close();
        const old = a.ws;
        a.ws = ws;
        a.state = "ready";
        delete a.error;
        attempt = 0;
        old?.close();
      };
      ws.onmessage = (msg) => {
        let env: { type?: string; envelope_id?: string; payload?: Record<string, unknown> };
        try {
          env = JSON.parse(String(msg.data));
        } catch {
          return;
        }
        // Slack is about to move the connection: a new one is opened first.
        if (env.type === "disconnect") return this.connect(a);
        if (!env.envelope_id) return;
        const ack = (payload?: unknown) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ envelope_id: env.envelope_id, ...(payload ? { payload } : {}) })); };
        // Acknowledged once taken in: until then Slack sends it again, and the core dedupes.
        if (env.type === "events_api") void this.onPayload(a, env.payload as never).then(() => ack(), (e) => console.error(`[slack] ${a.cfg.name}: not taken in: ${(e as Error).message}`));
        else if (env.type === "slash_commands") void this.command(a, env.payload as Record<string, string>).then(ack, () => {});
        else ack();
      };
      ws.onclose = () => {
        // An earlier one, replaced; or this one failed while the app's connection still works (it retries when that closes).
        if (a.ws && a.ws !== ws) return;
        delete a.ws;
        if (a.state === "stopped") return;
        a.state = "connecting";
        retry();
      };
      ws.onerror = () => { a.error = "Socket Mode connection failed"; };
    }, (e) => {
      // Retried here, backing off; `sync` leaves a connecting app alone.
      a.error = `apps.connections.open: ${(e as Error).message}`;
      retry();
    });
  }

  // ---- out: the lead conversation into Slack ---------------------------------------------------------------------

  /** One outbox item: into its instance's Slack thread, or the standing lead's home channel. A rate limit holds that channel only. */
  async send(item: OutboxItem): Promise<string> {
    const a = this.apps.get(item.app);
    const key = `${item.app}:${item.channel}`;
    const until = this.paused.get(key) ?? 0;
    if (until > Date.now()) throw new Later(until - Date.now());
    this.paused.delete(key);
    // An app that cannot post is in a state, not a wait: its posts fail, with why (Ops shows the step left).
    if (a?.state === "needs_app") throw new Undeliverable(a.error ?? `@${item.app} has no Slack app yet: see its setup (Ops, Connectors)`);
    if (a?.state === "needs_install") throw new Undeliverable(a.error ?? `@${item.app} is not installed in Slack yet: install it from Ops (Connectors)`);
    // Starting, or retrying after Slack or the network failed: its posts wait in their lines until the retry.
    if (!a?.creds.bot_token || !a.bot) throw new Later(Math.max((a?.retryAt ?? 0) - Date.now(), 10_000));
    const body = item.notice ? `*Mue:* ${toMrkdwn(item.text)}` : item.lead ? toMrkdwn(item.text) : `*${toMrkdwn(item.author_name ?? item.author ?? "someone")}* (in Mue): ${toMrkdwn(item.text)}`;
    const text = body.length > SLACK_MAX ? `${body.slice(0, SLACK_MAX)}… (cut: read the rest in Mue)` : body;
    try {
      const r = await this.call<{ ts: string }>("chat.postMessage", a.creds.bot_token, { channel: item.channel, text, unfurl_links: "false", ...(item.thread ? { thread_ts: item.thread } : {}) });
      this.unknown.delete(item.message_id);
      return r.ts;
    } catch (e) {
      if (e instanceof SlackError && e.retryAfter) {
        this.paused.set(key, Date.now() + e.retryAfter * 1000);
        throw new Later(e.retryAfter * 1000);
      }
      if (e instanceof SlackError && TOKEN_GONE.has(e.code) && a.state !== "stopped") {
        a.state = "needs_install";
        a.error = refusedToken(e.code);
      }
      if (e instanceof SlackError && FOR_GOOD.has(e.code)) throw new Undeliverable(e.code);
      // Slack's answer, but one not known here: it holds this post's line only, backing off, and fails it at last. The
      // network or Slack being down (no answer) is thrown: the whole connector waits for it.
      if (e instanceof SlackError && !SLACK_DOWN.has(e.code)) {
        const n = (this.unknown.get(item.message_id) ?? 0) + 1;
        if (n >= UNKNOWN_TRIES) {
          this.unknown.delete(item.message_id);
          throw new Undeliverable(`${e.code} (${n} tries)`);
        }
        if (this.unknown.size > 10_000) this.unknown.clear();
        this.unknown.set(item.message_id, n);
        const ms = UNKNOWN_MS * 2 ** (n - 1);
        this.paused.set(key, Date.now() + ms);
        throw new Later(ms, `${e.code}: try ${n} of ${UNKNOWN_TRIES}, again in ${ms / 1000}s`);
      }
      throw e;
    }
  }

  // ---- for admins: each app's setup -------------------------------------------------------------------------------

  setup(app: string): AppSetup | null {
    const a = this.apps.get(app);
    if (!a) return null;
    const c = a.creds;
    const secret = a.cfg.secret;
    const auto = !!this.tokenSecret;
    const install = this.installUrl(a);
    // Direct messages need a scope an earlier install did not grant. The app goes on as it is until it is installed again.
    const again = !!a.cfg.dm && !!c.bot_token && !c.scope?.split(",").includes(DM_SCOPE);
    const installed = !!c.bot_token && a.state !== "needs_install" && !again;
    const events = `${this.ctx.publicUrl.replace(/\/$/, "")}/connectors/slack/events/${app}`;
    return {
      state: a.state, ...(a.error || a.update ? { error: a.error ?? a.update!.error } : {}),
      steps: [
        { step: "create", done: !!c.client_id, detail: c.client_id ? `Slack app${c.app_id ? ` ${c.app_id}` : ""}, its credentials in secret ${secret}`
          : auto ? "Mue creates it from its manifest with the configuration token" : `Create it from its manifest (mue connectors --json), then set secret ${secret} to its credentials as JSON; or add config_token to let Mue do it` },
        { step: "install", done: installed, detail: installed ? `installed in workspace ${c.team_id ?? a.team ?? "?"}` : a.error && a.state === "needs_install" ? a.error
          : again ? `${auto ? "I" : "Update it from its manifest (mue connectors --json), then i"}nstall it again: direct messages need a new permission (${DM_SCOPE})` : "Install it in the Slack workspace", ...(install && !installed ? { url: install } : {}) },
        c.app_token
          ? { step: "socket", done: !!a.ws, detail: a.ws ? "Socket Mode connected" : "Socket Mode connecting (app_token)" }
          : { step: "socket", done: false, detail: `Optional, behind NAT: add an app-level token (connections:write) as app_token in secret ${secret}. Without it Slack posts to ${events}` },
        { step: "link", done: !!a.team && this.linked.includes(a.team), detail: `Test it: ${a.cfg.dm ? "message" : "mention"} @${app} in Slack, or type /mue link, and follow the link` },
      ],
      ...((!c.client_id || again) && !auto ? { manifest: this.manifestOf(a) } : {}),
    };
  }
}

const linkPrompt = (url: string) => `I take requests only from people linked to Mue. Link your Slack account (only you see this; the link works once, for 15 minutes): ${url}`;
