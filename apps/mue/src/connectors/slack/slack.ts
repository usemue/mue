// Slack, as pure functions (ADR 0016): what an event means for Mue, how Mue's text reads in Slack, the request
// signature, each app's manifest and its install state. No I/O here.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { InboundMessage } from "../../server/connectors.ts";

export interface SlackMessageEvent {
  type: string;
  subtype?: string;
  bot_id?: string;
  user?: string;
  text?: string;
  ts: string;
  thread_ts?: string;
  channel: string;
  /** `im`: a direct message to the app. */
  channel_type?: string;
}

/** Message subtypes that are someone's words; every other subtype (edits, joins, bots, deletions) is not. */
const SPOKEN = new Set([undefined, "thread_broadcast", "file_share"]);

/** Whether an event is a person's message (never a bot's, ours included). */
export function spoken(ev: SlackMessageEvent | undefined): ev is SlackMessageEvent & { user: string } {
  return !!ev && (ev.type === "message" || ev.type === "app_mention") && SPOKEN.has(ev.subtype) && !ev.bot_id && !!ev.user && !!ev.channel && !!ev.ts;
}

/** Whether a text names the bot `botUser`. */
export const mentions = (text: string | undefined, botUser: string) => new RegExp(`<@${botUser}(\\|[^>]*)?>`).test(text ?? "");

/** Slack's markup as plain text: this bot's own mention removed, people and channels by name, links as "label (url)". */
export function plainText(text: string, botUser: string, names: (id: string) => string | undefined): string {
  return text
    .replace(new RegExp(`<@${botUser}(\\|[^>]*)?>`, "g"), "")
    .replace(/<@([UW][A-Z0-9]+)(\|([^>]*))?>/g, (_, id: string, _l, label?: string) => `@${label ?? names(id) ?? id}`)
    .replace(/<#[CG][A-Z0-9]+\|([^>]*)>/g, "#$1")
    .replace(/<!(here|channel|everyone)>/g, "@$1")
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<(https?:[^>]+)>/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .trim();
}

/** The conversation a message belongs to: its thread, or a DM's whole channel (its threads too, ADR 0026). */
export const conversationOf = (ev: SlackMessageEvent) => (ev.channel_type === "im" ? ev.channel : ev.thread_ts ?? ev.ts);

/** A Slack message event as one inbound message for app `app`. */
export function toInbound(app: string, team: string, botUser: string, ev: SlackMessageEvent & { user: string }, names: (id: string) => string | undefined): InboundMessage {
  return {
    app, workspace: team, channel: ev.channel, thread: conversationOf(ev), id: ev.ts, user: ev.user, user_name: names(ev.user) ?? null,
    text: plainText(ev.text ?? "", botUser, names), mention: mentions(ev.text, botUser), top_level: (ev.thread_ts ?? ev.ts) === ev.ts,
    ...(ev.channel_type === "im" ? { dm: true } : {}),
  };
}

/**
 * Mue's Markdown as Slack's mrkdwn, as far as chat needs: bold, links, headings. Slack's own markup in the text
 * (`<!channel>`, `<@U…>`) is escaped first, so no post pings a channel or a person; the only markup left is the
 * http(s) links made here.
 */
export function toMrkdwn(md: string): string {
  return md
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/\*\*(.+?)\*\*/g, "*$1*")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)|]+)\)/g, "<$2|$1>")
    .replace(/^#{1,6}\s+(.+)$/gm, "*$1*");
}

/** Slack's v0 request signature: HMAC-SHA256 over "v0:{timestamp}:{body}", the timestamp within 5 minutes. */
export function verifySlack(signingSecret: string, headers: Headers, body: string, nowMs = Date.now()): boolean {
  const ts = headers.get("x-slack-request-timestamp");
  const sig = headers.get("x-slack-signature");
  if (!ts || !sig || !/^\d+$/.test(ts) || Math.abs(nowMs / 1000 - Number(ts)) > 300) return false;
  const want = Buffer.from(signSlack(signingSecret, body, Number(ts))["x-slack-signature"]!);
  const got = Buffer.from(sig);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Sign as Slack does (the mock and the tests send events with it). */
export function signSlack(signingSecret: string, body: string, ts = Math.floor(Date.now() / 1000)): Record<string, string> {
  return { "x-slack-request-timestamp": String(ts), "x-slack-signature": `v0=${createHmac("sha256", signingSecret).update(`v0:${ts}:${body}`).digest("hex")}` };
}

/** Events and history, replies, the reaction on a forwarded mention, people's names, and `/mue`. */
export const BOT_SCOPES = ["app_mentions:read", "channels:history", "groups:history", "chat:write", "reactions:write", "users:read", "commands"];
export const DM_SCOPE = "im:history";
/** An app's bot scopes: with `dm`, the direct messages people send it too (replies go to the DM's own channel: no `im:write`). */
export const botScopes = (dm: boolean) => (dm ? [...BOT_SCOPES, DM_SCOPE] : BOT_SCOPES);

/**
 * One Slack app per Mue app, named after it. HTTP Mode unless it has an app-level token (Socket Mode). Its redirects:
 * the install (`oauth/<app>`) and "Sign in with Slack" for linking (`link/callback`, the core's, ADR 0016). With `dm`
 * it takes direct messages (ADR 0026): their event and scope, and the App Home messages tab people write in.
 */
export function manifest(app: string, about: string, publicUrl: string, socket: boolean, dm = false) {
  const base = `${publicUrl.replace(/\/$/, "")}/connectors/slack`;
  const events = `${base}/events/${app}`;
  return {
    display_information: { name: app.split("-").map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ").slice(0, 35), description: about.slice(0, 140) },
    features: {
      bot_user: { display_name: app, always_online: true },
      slash_commands: [{ command: "/mue", description: dm ? "Link your Slack account to Mue, or start a new conversation" : "Link your Slack account to Mue, or unlink it", usage_hint: dm ? "link | unlink | new | help" : "link | unlink | help", should_escape: false, ...(socket ? {} : { url: events }) }],
      ...(dm ? { app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false } } : {}),
    },
    oauth_config: { redirect_urls: [`${base}/oauth/${app}`, `${base}/link/callback`], scopes: { bot: botScopes(dm), user: ["openid"] } },
    settings: {
      event_subscriptions: { bot_events: ["app_mention", "message.channels", "message.groups", ...(dm ? ["message.im"] : [])], ...(socket ? {} : { request_url: events }) },
      socket_mode_enabled: socket, org_deploy_enabled: false, token_rotation_enabled: false,
    },
  };
}

export const manifestHash = (m: unknown) => createHash("sha256").update(JSON.stringify(m)).digest("hex").slice(0, 32);

/** An install link's `state`: its app and when it was made (good for an hour), signed with the app's client secret. */
export function installState(app: string, clientSecret: string, at = Date.now()): string {
  const t = Math.floor(at / 1000);
  return `${app}.${t}.${createHmac("sha256", clientSecret).update(`install:${app}:${t}`).digest("hex").slice(0, 32)}`;
}

export function checkInstallState(state: string, app: string, clientSecret: string, now = Date.now()): boolean {
  const t = state.split(".")[1] ?? "";
  if (!/^\d{1,12}$/.test(t) || now - Number(t) * 1000 > 3_600_000) return false;
  const want = Buffer.from(installState(app, clientSecret, Number(t) * 1000));
  const got = Buffer.from(state);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** The Slack user an OpenID Connect `id_token` names, read from Slack's own token endpoint over TLS (so not re-verified). */
export function idTokenUser(idToken: string): { team: string; user: string } | null {
  try {
    const claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString()) as Record<string, unknown>;
    const team = claims["https://slack.com/team_id"];
    const user = claims["https://slack.com/user_id"];
    return typeof team === "string" && typeof user === "string" ? { team, user } : null;
  } catch {
    return null;
  }
}

/** Whether Slack timestamp `a` ("seconds.micros") is before `b`, exactly (as numbers they would round). */
export function tsBefore(a: string, b: string): boolean {
  const [as = "", af = ""] = a.split(".");
  const [bs = "", bf = ""] = b.split(".");
  return as.length !== bs.length ? as.length < bs.length : as !== bs ? as < bs : af.padEnd(6, "0") < bf.padEnd(6, "0");
}
