// A throwaway Mue (the apps/mue testkit: its own Postgres cluster, a real HTTP server with /v1/sync) and a relay
// acting as Ada through a CLI session with device `voice`. The voice platform is faked; the clock is ours.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createBunWebSocket } from "hono/bun";
import type { Actor } from "../../mue/src/domain/access.ts";
import { createSession } from "../../mue/src/server/auth.ts";
import { active, createDraft, mergeDraft, proposeDraft } from "../../mue/src/server/config.ts";
import * as content from "../../mue/src/server/content.ts";
import { Tailer } from "../../mue/src/server/events.ts";
import { buildApp } from "../../mue/src/server/http.ts";
import * as w from "../../mue/src/server/work.ts";
import { testEnv, type TestEnv } from "../../mue/src/testkit.ts";
import { SECRET_HEADER, SESSION_HEADER } from "../src/auth.ts";
import { configFrom, type Config } from "../src/config.ts";
import { Devices } from "../src/devices.ts";
import { Hub, HubServer } from "../src/hub.ts";
import { route } from "../src/main.ts";
import { Mue } from "../src/mue.ts";
import type { Provider } from "../src/provider/elevenlabs.ts";
import { Relay } from "../src/relay.ts";
import { cursorOf, memoryStore, type Cursor, type Store } from "../src/state.ts";
import type { Transcriber } from "../src/transcriber.ts";
import { Walk } from "../src/walk.ts";
import { Watcher } from "../src/watcher.ts";

export const MEMBER = "+15145550100"; // 555-01xx: fictional numbers
export const STRANGER = "+15145550199";
export const PIN = "482193";
export const TOOL_SECRET = "t".repeat(40);
export const WEBHOOK_SECRET = "w".repeat(24);
/** 10:00 in Toronto, a Saturday. */
export const MORNING = Date.parse("2026-11-21T15:00:00Z");
export const MIN = 60_000;

export interface Mueish {
  env: TestEnv;
  url: string;
  token: string;
  ada: Actor;
  claude: Actor;
  stop(): Promise<void>;
  /** A project Ada owns, led by @claude; returns its lead thread. */
  project(slug: string): Promise<string>;
  /** The lead posts in its thread. */
  leadPosts(thread: string, body: string): Promise<string>;
  /** An open approval addressed to Ada, raised in `thread` if given. */
  ask(body: string, options?: string[], thread?: string): Promise<string>;
  /** An FYI for Ada: not blocking, nothing to decide. */
  fyi(body: string): Promise<string>;
  /** A real proposed configuration draft: its approval ask (action `config.merge`), addressed to the admins. */
  configAsk(): Promise<string>;
  /** The lead wake offered now, if any: its thread and what it would be told. */
  leadOffered(): Promise<{ thread: string; prompt: string } | null>;
  /** Take the lead's pending wake and let it go idle, as its wrapper would. */
  settleLead(): Promise<void>;
}

export async function startMue(): Promise<Mueish> {
  process.env["MUE_LOG"] = "0";
  const env = await testEnv();
  const ada = env.actor("ada");
  const claude = env.actor("claude");
  const snap0 = await active(env.ctx);
  const d = await createDraft(env.ctx, ada.memberId, {
    "channels/leads/channel.yaml": "schema: 1\nid: ch_leads\ntitle: Leads\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\nops:\n  max_concurrent: 1\n",
    "ops/installation.yaml": `${snap0.files["ops/installation.yaml"]!.trimEnd()}\nleads: leads\n`,
    "policies/leads/default.md": "---\ntitle: Default lead\ndescription: Leads the work.\n---\nYou lead this project.\n",
  }, "mue-voice test");
  await mergeDraft(env.ctx, { memberId: ada.memberId, sessionKind: "cli" }, d.id, d.version, d.diff_hash);
  // @claude's wrapper advertises the leads channel's run, so its lead wakes are offered.
  await env.sql`insert into hosts (member_id, adverts) values (${claude.memberId}, ${env.sql.json({
    workspaces: ["monorepo"], capacity: 1, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
  } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
  const tailer = new Tailer(env.sql, 25);
  await tailer.start();
  const { upgradeWebSocket, websocket } = createBunWebSocket();
  const app = buildApp(env.ctx, { tailer, upgradeWebSocket });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch, websocket });
  const token = await createSession(env.ctx, ada.memberId, "cli", "voice");
  const m: Mueish = {
    env, url: `http://127.0.0.1:${server.port}`, token, ada, claude,
    async stop() {
      server.stop(true);
      tailer.stop();
      await env.close();
    },
    async project(slug) {
      const p = await content.createProject(env.ctx, ada, { slug, title: `Project ${slug}`, goal: `Make ${slug} better.`, lead: "claude" });
      return p.lead_thread!;
    },
    async leadPosts(thread, body) {
      return (await w.reply(env.ctx, claude, thread, body)).id;
    },
    async ask(body, options = ["approve", "reject"], thread) {
      const id = `qn_${crypto.randomUUID().replace(/-/g, "").slice(0, 26)}`;
      await env.sql`insert into questions (id, thread_id, blocking, to_kind, to_id, body, pattern, options)
                    values (${id}, ${thread ?? null}, true, 'member', ${ada.memberId}, ${body}, 'approval', ${env.sql.json(options)})`;
      return id;
    },
    async fyi(body) {
      const id = `qn_${crypto.randomUUID().replace(/-/g, "").slice(0, 26)}`;
      await env.sql`insert into questions (id, blocking, to_kind, to_id, body, pattern) values (${id}, false, 'member', ${ada.memberId}, ${body}, 'fyi')`;
      return id;
    },
    async configAsk() {
      const snap = await active(env.ctx);
      const path = "channels/general/channel.yaml";
      const draft = await createDraft(env.ctx, ada.memberId, { [path]: `${snap.files[path]!.trimEnd()}\n# changed by phone?\n` }, "Change general by phone");
      return (await proposeDraft(env.ctx, ada.memberId, draft.id)).question_id;
    },
    async leadOffered() {
      const o = await w.offer(env.ctx, claude.memberId, null, false, "lead");
      if (!o) return null;
      await w.claim(env.ctx, { memberId: claude.memberId, sessionKind: "claim", claimId: o.claim_id }, o.thread.id);
      await w.report(env.ctx, claude.memberId, o.claim_id, { outcome: "idle" });
      return { thread: o.thread.id, prompt: o.continuation?.prompt ?? o.prompt };
    },
    async settleLead() {
      while (await m.leadOffered());
    },
  };
  return m;
}

/** The phone line's keys, all fake. */
export const PHONE_ENV: Record<string, string> = {
    MUE_VOICE_TOOL_SECRET: TOOL_SECRET,
    ELEVENLABS_WEBHOOK_SECRET: WEBHOOK_SECRET,
    ELEVENLABS_API_KEY: "fake",
    ELEVENLABS_AGENT_ID: "agent_fake",
    ELEVENLABS_PHONE_NUMBER_ID: "phnum_fake",
    TWILIO_NUMBER: "+15145550111",
    MEMBER_NUMBER: MEMBER,
    MUE_VOICE_PIN: PIN,
    MUE_VOICE_ALERT_CHANNEL: "general",
};

/** The name the single-server tests give their Mue. */
export const SERVER = "mue";

/** A config on `servers` (name → URL; the token files are never read in tests), with the phone line unless `phone` is false. */
export function testConfig(servers: Record<string, string> | string, over: Record<string, string> = {}, phone = true): Config {
  const list = typeof servers === "string" ? { [SERVER]: servers } : servers;
  return configFrom({
    HOME: "/nonexistent",
    MUE_VOICE_PUBLIC_URL: "https://voice.example.test",
    MUE_VOICE_SERVERS: Object.entries(list).map(([name, url]) => `${name} ${url} /nonexistent/${name}.token`).join(", "),
    ...(phone ? PHONE_ENV : {}),
    ...over,
  });
}

export const CHUNK = 64 * 1024;
/** A request body with no end and no declared length; `read` is how many bytes were taken from it. */
export function endless() {
  let read = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      read += CHUNK;
      c.enqueue(new Uint8Array(CHUNK).fill(32));
    },
    cancel() {
      cancelled = true;
    },
  }, { highWaterMark: 0 });
  return { stream, read: () => read, cancelled: () => cancelled };
}

export class FakeProvider implements Provider {
  calls: { to: string; vars: Record<string, string>; conversationId: string }[] = [];
  fail = false;
  async startCall(to: string, vars: Record<string, string>) {
    if (this.fail) throw new Error("provider down");
    const conversationId = `conv_${this.calls.length + 1}`;
    this.calls.push({ to, vars, conversationId });
    return { conversationId };
  }
}

export interface Rig {
  mue: Mueish;
  /** The relay's Mue client (as Ada, device `voice`). */
  client: Mue;
  hub: Hub;
  /** The single server's "briefed up to" cursor. */
  cursor(): Cursor;
  relay: Relay;
  watcher: Watcher;
  provider: FakeProvider;
  clock: { t: number };
  /** POST a tool webhook with the right secret; `mue_session` goes in the session header, as the platform sends it. */
  tool(name: string, args: Record<string, unknown>): Promise<Record<string, any>>;
  /** A call-start webhook for an inbound call from `caller`; returns its session. */
  callIn(caller: string): Promise<string>;
}

/** A relay on `mue`; `fetcher` stands between it and Mue (to fail or hold requests), `store` survives a restart. */
export function rig(mue: Mueish, over: Record<string, string> = {}, o: { fetcher?: typeof fetch; store?: Store } = {}): Rig {
  const clock = { t: MORNING };
  const now = () => clock.t;
  const cfg = testConfig(mue.url, over);
  const client = new Mue(mue.url, mue.token, o.fetcher);
  const hub = new Hub([new HubServer(SERVER, client)], o.store ?? memoryStore(), now);
  const relay = new Relay(cfg, hub);
  const provider = new FakeProvider();
  const watcher = new Watcher(cfg, relay, provider, now);
  const post = async (path: string, { mue_session, ...args }: Record<string, unknown>) => {
    const headers: Record<string, string> = { [SECRET_HEADER]: TOOL_SECRET, "content-type": "application/json" };
    if (typeof mue_session === "string") headers[SESSION_HEADER] = mue_session;
    const res = await relay.fetch(new Request(`http://relay${path}`, { method: "POST", headers, body: JSON.stringify(args) }));
    if (res.status !== 200) throw new Error(`${path}: ${res.status}`);
    return (await res.json()) as Record<string, any>;
  };
  return {
    mue, client, hub, relay, watcher, provider, clock,
    cursor: () => cursorOf(hub.store.state, SERVER),
    tool: (name, args) => post(`/tools/${name}`, args),
    async callIn(caller) {
      const r = await post("/calls/inbound", { caller_id: caller, agent_id: "agent_fake", called_number: "+15145550111", call_sid: "CA1", conversation_id: "conv_in" });
      return r["dynamic_variables"]["secret__mue_session"] as string;
    },
  };
}

/** An inbound call from Alice that passed the PIN. */
export async function aliceOnTheLine(r: Rig): Promise<string> {
  const s = await r.callIn(MEMBER);
  const v = await r.tool("verify_pin", { mue_session: s, pin: PIN });
  if (!v["ok"]) throw new Error("PIN refused");
  return s;
}

/** Speech to text for tests: a clip's bytes are its transcript, as UTF-8. `held` makes the next one wait; `fail` throws. */
export class FakeTranscriber implements Transcriber {
  heard: string[] = [];
  held: Promise<void> | null = null;
  fail: Error | null = null;
  /** Hold the next transcription until the returned function is called. */
  hold(): () => void {
    let release = () => {};
    this.held = new Promise((r) => (release = r));
    return release;
  }
  async transcribe(audio: Uint8Array<ArrayBuffer>) {
    const held = this.held;
    this.held = null;
    if (held) await held;
    if (this.fail) throw this.fail;
    const text = new TextDecoder().decode(audio);
    this.heard.push(text);
    return text.trim();
  }
}

export interface WalkRig {
  hub: Hub;
  walk: Walk;
  relay: Relay;
  devices: Devices;
  transcriber: FakeTranscriber;
  clock: { t: number };
  /** The hub's whole HTTP surface, as main.ts routes it. */
  fetch: (req: Request) => Promise<Response>;
  /** A request to the hub, with a device token if given; the JSON answer and its status. */
  call(method: string, path: string, o?: { token?: string; body?: unknown; raw?: Uint8Array; type?: string }): Promise<{ status: number; body: Record<string, any> }>;
  /** Pair a device through `bun run pair`'s code and `POST /pair`; its token. */
  pair(name?: string): Promise<string>;
  /** Upload a clip saying `text` (a yes for a read-back carries its `nonce`); its ID. */
  clip(token: string, text: string, nonce?: string): Promise<string>;
  /** A server's cursor. */
  cursor(server: string): Cursor;
  close(): void;
}

/** A hub on several Mue servers (name → testkit Mue), with no phone line unless `phone`; `fetchers` stand between it and a server. */
export function walkRig(servers: Record<string, Mueish>, o: { phone?: boolean; transcriber?: boolean; fetchers?: Record<string, typeof fetch> } = {}): WalkRig {
  const clock = { t: MORNING };
  const now = () => clock.t;
  const home = mkdtempSync(`${tmpdir()}/mue-voice-walk-`);
  const cfg = testConfig(Object.fromEntries(Object.entries(servers).map(([n, m]) => [n, m.url])), { MUE_VOICE_HOME: home }, o.phone ?? false);
  const hub = new Hub(Object.entries(servers).map(([n, m]) => new HubServer(n, new Mue(m.url, m.token, o.fetchers?.[n]))), memoryStore(), now);
  const devices = new Devices(home, now);
  const transcriber = new FakeTranscriber();
  const walk = new Walk(cfg, hub, devices, o.transcriber === false ? null : transcriber);
  const relay = new Relay(cfg, hub);
  const fetch = route(relay, walk);
  const call: WalkRig["call"] = async (method, path, c = {}) => {
    const headers: Record<string, string> = {};
    if (c.token) headers["authorization"] = `Bearer ${c.token}`;
    let body: BodyInit | undefined;
    if (c.raw) {
      body = c.raw as Uint8Array<ArrayBuffer>;
      headers["content-type"] = c.type ?? "audio/ogg";
    } else if (c.body !== undefined) {
      body = JSON.stringify(c.body);
      headers["content-type"] = "application/json";
    }
    const res = await fetch(new Request(`http://hub${path}`, { method, headers, ...(body === undefined ? {} : { body }) }));
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> };
  };
  return {
    hub, walk, relay, devices, transcriber, clock, fetch, call,
    async pair(name = "pixel") {
      const { code } = devices.newPairing();
      const r = await call("POST", "/pair", { body: { code, name } });
      if (r.status !== 200) throw new Error(`pairing failed: ${r.status}`);
      return r.body["token"] as string;
    },
    async clip(token, text, nonce) {
      const query = nonce === undefined ? "" : `?nonce=${encodeURIComponent(nonce)}`;
      const r = await call("POST", `/walk/clips${query}`, { token, raw: new TextEncoder().encode(text) });
      if (r.status !== 200) throw new Error(`clip failed: ${r.status} ${JSON.stringify(r.body)}`);
      return r.body["clip_id"] as string;
    },
    cursor: (server) => cursorOf(hub.store.state, server),
    close: () => rmSync(home, { recursive: true, force: true }),
  };
}
