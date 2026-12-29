// mue-voice: `MUE_VOICE_ENV=~/.config/mue-voice/voice.env bun src/main.ts` (README: "Run it").
import { loadConfig, readToken } from "./config.ts";
import { Devices } from "./devices.ts";
import { Hub, HubServer } from "./hub.ts";
import { Mue } from "./mue.ts";
import { elevenLabs, elevenLabsTranscriber } from "./provider/elevenlabs.ts";
import { Relay } from "./relay.ts";
import { fileStore } from "./state.ts";
import { Walk } from "./walk.ts";
import { Watcher } from "./watcher.ts";

/**
 * Listen to one Mue server's /v1/sync; any change calls `onChange`. Reconnects with backoff; the minute tick covers gaps.
 * The session goes as the web client's does, in its cookie and with the server's own origin: never in the URL, which
 * proxies log.
 */
export function subscribe(server: HubServer, onChange: () => void, log: (l: string) => void): () => void {
  let ws: WebSocket | null = null;
  let stopped = false;
  let delay = 1000;
  const url = `${server.mue.server.replace(/^http/, "ws")}/v1/sync`;
  const headers = { cookie: `mue_session=${encodeURIComponent(server.mue.token)}`, origin: new URL(server.mue.server).origin };
  const open = () => {
    if (stopped) return;
    ws = new WebSocket(url, { headers } as never); // Bun's option, not the DOM's
    ws.onopen = () => {
      delay = 1000;
      onChange();
    };
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data)) as { inbox?: boolean; threads?: string[] };
      if (msg.inbox || msg.threads?.length) onChange();
    };
    ws.onclose = (e) => {
      if (stopped) return;
      if (e.code === 4401) log(`${server.name}: Mue refused the session (revoked or expired): log in again with \`bun run login --server ${server.name}\``);
      setTimeout(open, delay);
      delay = Math.min(delay * 2, 60_000);
    };
  };
  open();
  return () => {
    stopped = true;
    ws?.close();
  };
}

/** Route a request: `/pair` and `/walk/*` to the walk API, the rest (health, the phone line's webhooks) to the relay. */
export function route(relay: Relay, walk: Walk) {
  return (req: Request, server?: Bun.Server<{ device: string }>): Promise<Response> => {
    const path = new URL(req.url).pathname;
    return path === "/pair" || path.startsWith("/walk/") ? walk.fetch(req, server) : relay.fetch(req);
  };
}

/**
 * The hub's Bun.serve options. A route that throws is logged and answered with a plain sentence: never Bun's
 * development error page, which shows the stack and the source paths.
 */
export function serveOptions(port: number, relay: Relay, walk: Walk, log: (l: string) => void) {
  return {
    port,
    hostname: "127.0.0.1",
    development: false,
    fetch: route(relay, walk),
    websocket: walk.websocket,
    error(e: Error) {
      log(`unhandled error: ${e.stack ?? e.message}`);
      return Response.json({ ok: false, say: "Something went wrong on the hub." }, { status: 500 });
    },
  };
}

const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

if (import.meta.main) {
  const path = process.env["MUE_VOICE_ENV"];
  if (!path) throw new Error("set MUE_VOICE_ENV to the relay's env file (README)");
  const cfg = await loadConfig(path);
  const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
  // A stray rejection is logged, not fatal: the relay keeps serving calls and the minute tick tries again.
  process.on("unhandledRejection", (e) => log(`unhandled rejection: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`));
  const servers = await Promise.all(cfg.servers.map(async (s) => new HubServer(s.name, new Mue(s.url, await readToken(s)))));
  const hub = new Hub(servers, fileStore(cfg.home));
  hub.log = log;
  // A server that is down at start is not fatal: the others are served, and it comes back on its own (me() retries).
  for (const s of servers) {
    try {
      log(`${s.name}: acting in Mue as @${(await s.me()).handle} on ${s.mue.server}`);
    } catch (e) {
      log(`${s.name}: unreachable at start (${why(e)})`);
    }
  }
  const relay = new Relay(cfg, hub);
  relay.log = log;
  const transcriber = cfg.elevenlabsApiKey ? elevenLabsTranscriber({ apiKey: cfg.elevenlabsApiKey }) : null;
  const walk = new Walk(cfg, hub, new Devices(cfg.home), transcriber);
  walk.log = log;
  if (!transcriber) log("no ELEVENLABS_API_KEY: /walk/clips is off (no speech to text)");
  let watcher: Watcher | null = null;
  if (cfg.phone) {
    // A lock alert that did not reach Mue before a stop or a crash goes now (and on every tick until it does).
    await relay.flushPinAlert();
    watcher = new Watcher(cfg, relay, elevenLabs({ apiKey: cfg.elevenlabsApiKey!, agentId: cfg.phone.agentId, phoneNumberId: cfg.phone.phoneNumberId }));
    watcher.log = log;
    await watcher.prime().catch((e) => log(`reading the news at start failed: ${why(e)}`));
  } else {
    try {
      await hub.news();
      hub.store.save();
    } catch (e) {
      log(`reading the news at start failed: ${why(e)}`);
    }
    log("no phone line: the hub serves the walk API only, never rings, and refuses calls in");
  }
  const tick = () => {
    if (watcher) void watcher.tick().catch((e) => log(`watcher: ${e instanceof Error ? e.message : e}`));
    void walk.poke().catch((e) => log(`walk: ${e instanceof Error ? e.message : e}`));
  };
  for (const s of servers) subscribe(s, tick, log);
  setInterval(() => {
    walk.sweep();
    tick();
  }, 60_000);
  const server = Bun.serve(serveOptions(cfg.port, relay, walk, log));
  log(`listening on 127.0.0.1:${server.port}; public at ${cfg.publicUrl}`);
}
