// Live previews (ADR 0022) end to end: a real server, the real wrapper (`serve`, with T3 stubbed), the real CLI and real
// processes. A preview outlives the claim that started it when its thread only waits, and leaves no process, port or
// directory behind once anything ends it.
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createBunWebSocket } from "hono/bun";
import type { Actor } from "../src/domain/access.ts";
import { PREVIEW_BUN } from "../src/domain/previews.ts";
import { Client } from "../src/cli/client.ts";
import { serve, type HostT3 } from "../src/host/main.ts";
import { bornAt, type PREVIEW_TIMING } from "../src/host/previews.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { buildApp } from "../src/server/http.ts";
import * as people from "../src/server/people.ts";
import { previewGateway, Tunnels } from "../src/server/preview-gateway.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

const VITE = new URL("../node_modules/vite/bin/vite.js", import.meta.url).pathname;
const MAIN = new URL("../src/cli/main.ts", import.meta.url).pathname;
const RUN = { adapter: "t3code", workspace: "monorepo", provider: "claudeAgent", model: "claude-opus-5-5", effort: "high" };
const member = (key: string, extra = "") => `id: mb_01prv${key.padEnd(21, "0")}\nname: ${key}\nkind: agent\nrole: member\nteams: [agents]\n${extra}`;

let env: TestEnv;
let server: ReturnType<typeof Bun.serve>;
let url: string;
let ada: Actor;
const tunnels = new Tunnels();
const ids: Record<string, string> = {};

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  const d = await createDraft(env.ctx, ada.memberId, {
    "people/members/one.yaml": member("one"),
    "people/members/two.yaml": member("two"),
    "channels/prev/channel.yaml": `schema: 1\nid: ch_01prv${"prev".padEnd(21, "0")}\ntitle: prev\nprocess:\n  run: ${JSON.stringify(RUN)}\n  exits:\n    done: { kind: settle, summary: { required: false } }\n    question: { kind: wait, ask: { pattern: question, to: owner, options: optional } }\naccess:\n  grants:\n    work: [member:one, member:two]\n`,
  }, "previews");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  const snap = await active(env.ctx);
  for (const m of ["one", "two"]) ids[m] = snap.byHandle.get(m)!;
  const { upgradeWebSocket, websocket } = createBunWebSocket();
  const app = buildApp(env.ctx, { upgradeWebSocket, tunnels });
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch, websocket, idleTimeout: 60 });
  url = env.ctx.publicUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(async () => {
  void server.stop(true); // not awaited: in Bun 1.3 it never settles once a WebSocket was closed from the server
  await env.close();
});

const groupLives = (pid: number) => {
  try {
    return process.kill(-pid, 0);
  } catch {
    return false;
  }
};
/** Processes carrying this preview's mark, read here rather than through the code under test. */
const procs = (id: string) => readdirSync("/proc").filter((n) => /^\d+$/.test(n)).filter((n) => {
  try {
    return readFileSync(`/proc/${n}/environ`, "latin1").split("\0").includes(`MUE_PREVIEW=${id}`);
  } catch {
    return false;
  }
});
const answers = (port: number) => fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1_000) }).then((r) => r.json().catch(() => ({})) as Promise<Record<string, string>>, () => null);
async function until(check: () => boolean | Promise<boolean>, what: string, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; !(await check());) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}
const row = async (id: string) => (await env.sql<{ state: string; ended_reason: string | null; port: number | null; host_id: string }[]>`select state, ended_reason, port, host_id from previews where id = ${id}`)[0]!;

/** A wrapper of agent `one` on its own home, serving until `stop`. */
async function wrapper(o: { timing?: Partial<typeof PREVIEW_TIMING>; previews?: number; mode?: string; bun?: string } = {}) {
  const home = mkdtempSync(`${tmpdir()}/mp-`);
  const work = `${home}/work`;
  mkdirSync(work);
  // A server that says what it was started with, a child in its group and one that left it.
  writeFileSync(`${work}/server.ts`, `Bun.serve({ port: Number(process.env.PORT), hostname: process.env.BIND ?? "127.0.0.1", fetch: (r) => new URL(r.url).pathname === "/broken" ? new Response("no", { status: 500 }) : Response.json({ ...process.env, cwd: process.cwd() }) });`);
  const running = new Set<string>();
  const t3 = {
    projects: async () => [{ id: "p1", title: "monorepo", workspaceRoot: work }],
    providers: async () => [{ id: "claudeAgent", runtimeModes: null, models: [{ slug: "claude-opus-5-5", effortOption: "effort", efforts: ["high"] }] }],
    runState: async (id: string) => ({ running: running.has(id), runId: "run", failed: false, usageLimited: false }),
    transcript: async () => ({ summary: "s", text: "t" }), fullTranscript: async () => "[]",
    createThread: async () => {}, settle: async () => {},
    sendMessage: async (id: string) => void running.add(id), interrupt: async (id: string) => void running.delete(id),
  } as unknown as HostT3;
  const token = await createSession(env.ctx, ids["one"]!, "host");
  // `down`: every call this wrapper makes fails, as when the server cannot be reached.
  const down = { on: false };
  const real = new Client(url, token);
  // Offer polls are kept short, so a stopping wrapper is not waited for.
  const c = { server: url, token, call: ((id: Parameters<Client["call"]>[0], params, body, query, opts) => (down.on ? Promise.reject(new Error("server down"))
    : real.call(id, params, id === "host.offer" ? { ...(body as object), wait_ms: 50 } : body, query, opts))) as Client["call"] };
  let drain = new AbortController();
  let serving: Promise<unknown> = Promise.resolve();
  const start = () => {
    drain = new AbortController();
    serving = serve({
      conf: { server: url, t3: { url: "http://t3.test" }, runtime_mode: o.mode ?? "full-access", capacity: 4, ...(o.previews === undefined ? {} : { previews: o.previews }) },
      c, t3, home, scratch: `${home}/s`, signal: drain.signal, timing: { beat: 60, idlePoll: 5, idleWait: 2_000, retry: 20 }, previewTiming: { tick: 50, poll: 25, grace: 400, ...o.timing }, bun: o.bun ?? PREVIEW_BUN,
    });
  };
  start();
  const claims = new Set<string>();
  /** A new thread, or `thread`, taken by this wrapper: its claim and token file. */
  const claimed = async (thread?: string) => {
    const th = thread ?? (await w.postRoot(env.ctx, ada, "prev", { title: "Build it", body: "" })).id;
    let claim = "";
    await until(async () => {
      const [r] = await env.sql<{ id: string }[]>`select id from claims where thread_id = ${th} and status = 'active' and host_id = ${ids["one"]!} and t3_thread_id is not null`;
      claim = r?.id ?? "";
      return !!claim && !claims.has(claim) && running.size > 0;
    }, "the claim");
    claims.add(claim);
    return { thread: th, claim, tokenFile: `${home}/claims/${claim}/token` };
  };
  /** The CLI as the run's agent calls it. */
  const mue = async (tokenFile: string, ...args: string[]) => {
    const p = Bun.spawn(["bun", MAIN, ...args], { env: { ...process.env, MUE_SERVER: url, MUE_CLAIM_TOKEN_FILE: tokenFile, SECRET_THING: "s3cret", MUE_CONFIG_DIR: `${home}/cfg` }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out, err };
  };
  const CMD = "sleep 900 & setsid sleep 900 & exec bun server.ts";
  /** A live preview of a claim, checked to be up with all its processes. */
  const preview = async (tokenFile: string, cmd = CMD, ...more: string[]) => {
    const r = await mue(tokenFile, "preview", "start", "--json", "--cmd", cmd, ...more);
    if (r.code !== 0) throw new Error(r.err);
    const p = JSON.parse(r.out) as { id: string; port: number };
    expect(await answers(p.port)).not.toBeNull();
    if (cmd === CMD) expect(procs(p.id)).toHaveLength(3);
    expect(existsSync(`${home}/s/${p.id}`)).toBe(true);
    return p;
  };
  /** Nothing of the preview is left, and the server knows why. */
  const gone = async (p: { id: string; port: number }, reason: string) => {
    await until(() => !procs(p.id).length, `the end of ${p.id} (${reason})`);
    await until(() => !existsSync(`${home}/s/${p.id}`), "its temporary directory to go");
    expect(await answers(p.port)).toBeNull();
    await until(async () => (await row(p.id)).state === "ended", "the server to know");
    expect((await row(p.id)).ended_reason).toBe(reason);
  };
  /** The run's turn is over in T3. */
  const idle = () => running.clear();
  const halt = async () => {
    drain.abort();
    await serving;
  };
  const stop = async () => {
    down.on = false;
    await halt();
    rmSync(home, { recursive: true, force: true });
  };
  return { home, work, down, token, start, halt, claimed, mue, preview, gone, idle, stop };
}
type Wrapper = Awaited<ReturnType<typeof wrapper>>;

let h: Wrapper;
afterEach(async () => {
  await h?.stop();
  for (const t of await env.sql<{ id: string }[]>`select id from threads where state in ('ready', 'blocked', 'waiting', 'claimed')`) await w.threadVerb(env.ctx, ada, t.id, "cancel").catch(() => {});
  delete env.ctx.previewDomain;
});
/** Previews are on, and a wrapper runs a claim. */
async function on(o: Parameters<typeof wrapper>[0] = {}) {
  env.ctx.previewDomain = "previews.test";
  h = await wrapper(o);
  return h.claimed();
}
const exit = (c: { thread: string; tokenFile: string }, name: "done" | "question") => {
  writeFileSync(`${h.home}/ask.yaml`, "body: Is it right?\n");
  return h.mue(c.tokenFile, "exit", name, "--thread", c.thread, "--summary", "s", ...(name === "question" ? ["--ask-file", `${h.home}/ask.yaml`] : []));
};

test("a Vite app opens on its own origin, and hot reload works across a question, its answer and the next run", async () => {
  const c = await on();
  env.ctx.previewDomain = "preview.localhost";
  const gate = await previewGateway(env.ctx, tunnels, { port: 0, bun: PREVIEW_BUN });
  try {
    const site = `${h.work}/site`;
    mkdirSync(site);
    writeFileSync(`${site}/index.html`, `<!doctype html><title>Site</title><p id="out"></p><script type="module" src="/main.js"></script>`);
    const say = (word: string) => writeFileSync(`${site}/main.js`, `document.querySelector("#out").textContent = "${word}";\nimport.meta.hot.accept();\n`);
    say("one");
    expect(tunnels.open(ids["one"]!, "pv_any")).toBeNull(); // no live preview, no tunnel
    const p = await h.preview(c.tokenFile, `cd site && exec bun ${VITE} --port $PORT --strictPort --host 127.0.0.1`);
    await until(() => {
      const s = tunnels.open(ids["one"]!, "pv_any");
      s?.reset();
      return !!s;
    }, "the tunnel");
    // As a browser: Mue's link, the ticket, the cookie, the page. Only the resolving of *.localhost is done by hand.
    const open = await fetch(`${url}/v1/previews/${p.id}/open`, { redirect: "manual", headers: { cookie: `mue_session=${await createSession(env.ctx, ada.memberId, "browser")}` } });
    const { origin, host, pathname, search } = new URL(open.headers.get("location")!);
    expect(origin).toBe(`http://${p.id.replace("_", "-")}.preview.localhost:${gate.port}`);
    const get = (path: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${gate.port}${path}`, { redirect: "manual", headers: { host, ...headers } });
    const cookie = (await get(pathname + search)).headers.get("set-cookie")!.split(";")[0]!;
    const text = async (path: string) => (await get(path, { cookie, "sec-fetch-site": "same-origin" })).text();
    expect(await text("/")).toContain("/@vite/client");
    expect(await text("/main.js")).toContain(`"one"`);
    const token = /wsToken = "([^"]+)"/.exec(await text("/@vite/client"))![1]!;
    const said: { type: string }[] = [];
    let closed = false;
    const ws = new WebSocket(`ws://127.0.0.1:${gate.port}/?token=${token}`, { headers: { host, origin, cookie }, protocols: ["vite-hmr"] } as never);
    ws.onmessage = (e) => void said.push(JSON.parse(String(e.data)));
    ws.onclose = () => void (closed = true);
    const change = async (word: string) => {
      await Bun.sleep(100); // Vite's watcher drops a change within 50 ms of the last one
      say(word);
      await until(() => said.some((m) => m.type === "update"), `the update to "${word}"`);
      said.splice(0);
      expect(await text(`/main.js?t=${Date.now()}`)).toContain(`"${word}"`);
    };
    await until(() => said.some((m) => m.type === "connected"), "hot reload to connect");
    await change("two");
    expect((await exit(c, "question")).err).toBe("");
    h.idle();
    await until(() => !existsSync(c.tokenFile), "the claim to be retired");
    await change("three");
    const [ask] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${c.thread} and answered_at is null`;
    await w.answerAsk(env.ctx, ada, ask!.id, "yes");
    const next = await h.claimed(c.thread);
    await change("four");
    expect(closed).toBe(false);
    // A person's CLI shows the link and shares it; the run's own cannot.
    const cli = await createSession(env.ctx, ada.memberId, "cli");
    const mine = async (...args: string[]) => {
      const { MUE_CLAIM_TOKEN_FILE: _f, MUE_CLAIM_TOKEN: _t, ...rest } = process.env;
      return (await new Response(Bun.spawn(["bun", MAIN, ...args], { env: { ...rest, MUE_SERVER: url, MUE_TOKEN: cli, MUE_CONFIG_DIR: `${h.home}/cfg` } }).stdout).text()).trim();
    };
    expect(await mine("preview", "share", p.id)).toContain("everyone who reads its thread");
    for (const seen of [await mine("previews"), await mine("thread", c.thread)]) expect(seen).toContain(`open: ${url}/v1/previews/${p.id}/open  (shared`);
    expect(await mine("preview", "share", p.id, "--undo")).toBe("no longer shared");
    expect((await h.mue(next.tokenFile, "preview", "share", p.id)).code).not.toBe(0);
    expect((await h.mue(next.tokenFile, "preview", "revoke", p.id)).code).not.toBe(0);
    expect(closed).toBe(false);
    // The end of the thread ends the preview, its viewers' connections and the tunnel.
    expect((await exit(next, "done")).err).toBe("");
    await until(() => closed, "the socket to close");
    expect((await get("/", { cookie })).status).toBe(303);
    await h.gone(p, "thread_settled");
    await until(() => tunnels.open(ids["one"]!, "pv_any") === null, "the tunnel to close");
  } finally {
    gate.stop();
  }
}, 60_000);

test("a stream never reaches another process that took a preview's port", async () => {
  const c = await on({ timing: { tick: 60_000 } });
  writeFileSync(`${h.work}/quit.ts`, `const s = Bun.serve({ port: Number(process.env.PORT), hostname: "127.0.0.1", fetch: () => (setTimeout(() => s.stop(true), 100), Response.json({})) }); setInterval(() => {}, 1_000);`);
  const p = await h.preview(c.tokenFile, "exec bun quit.ts"); // it answers once, and is still running without its listener
  const thief = await (async () => {
    for (;;) {
      try {
        return Bun.serve({ port: p.port, hostname: "127.0.0.1", fetch: () => new Response("stolen") });
      } catch {
        await Bun.sleep(20);
      }
    }
  })();
  try {
    await until(() => !!tunnels.open(ids["one"]!, "pv_any"), "the tunnel");
    const s = tunnels.open(ids["one"]!, p.id)!;
    void s.write(new TextEncoder().encode("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"));
    expect(await s.read().then(() => "answered", (e: Error) => e.message)).toBe("no such preview here");
  } finally {
    await thief.stop(true);
  }
}, 40_000);

test("viewing keeps a preview that would end for lack of use", async () => {
  const c = await on({ timing: { idle: 1_500 } });
  const p = await h.preview(c.tokenFile, "exec bun server.ts");
  let s: ReturnType<Tunnels["open"]> = null;
  for (const end = Date.now() + 3_000; Date.now() < end; await Bun.sleep(200)) {
    s = tunnels.open(ids["one"]!, p.id);
  }
  expect((await row(p.id)).state).toBe("live");
  expect(s).not.toBeNull();
  await h.gone(p, "idle"); // the last one is still open: only a new one is use
}, 40_000);

test("a preview survives a question exit and its continuation, and ends when its thread settles", async () => {
  const c = await on();
  const p = await h.preview(c.tokenFile, undefined, "--title", "The page", "--notes", "Click **Save**");
  const before = procs(p.id);
  expect((await exit(c, "question")).err).toBe("");
  h.idle();
  await until(() => !existsSync(c.tokenFile), "the claim to be retired");
  await Bun.sleep(300); // several beats and ticks
  expect(procs(p.id)).toEqual(before);
  expect(await answers(p.port)).not.toBeNull();
  // The answer brings the thread back to this wrapper: a new claim, the same process on the same port.
  const [ask] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${c.thread} and answered_at is null`;
  await w.answerAsk(env.ctx, ada, ask!.id, "yes");
  const next = await h.claimed(c.thread);
  expect(next.claim).not.toBe(c.claim);
  expect(procs(p.id)).toEqual(before);
  expect(await answers(p.port)).not.toBeNull();
  // The new claim has the thread's previews: it changes this one's notes, and its exit ends it.
  expect((await h.mue(next.tokenFile, "preview", "notes", p.id, "Now click **Send**")).code).toBe(0);
  const listed = JSON.parse((await h.mue(next.tokenFile, "previews", "--json")).out);
  expect(listed.previews).toMatchObject([{ id: p.id, thread: c.thread, title: "The page", notes_md: "Now click **Send**", state: "live", port: p.port, agent: "one", wrapper: "one" }]);
  expect((await exit(next, "done")).err).toBe("");
  await h.gone(p, "thread_settled");
}, 40_000);

test("the command gets PORT and its own TMPDIR, and nothing of the claim or its secrets", async () => {
  const c = await on();
  const p = await h.preview(c.tokenFile);
  expect(p.port).toBeGreaterThanOrEqual(47_000);
  expect(p.port).toBeLessThanOrEqual(47_999);
  const seen = (await answers(p.port))!;
  expect(seen).toMatchObject({ PORT: String(p.port), TMPDIR: `${h.home}/s/${p.id}`, cwd: h.work, HOME: process.env["HOME"]! });
  expect(Object.keys(seen).filter((k) => k.startsWith("MUE_"))).toEqual(["MUE_PREVIEW"]);
  expect(JSON.stringify(seen)).not.toContain("s3cret");
  // Its agent stops it at once.
  const r = await h.mue(c.tokenFile, "preview", "stop", p.id);
  expect(r).toMatchObject({ code: 0, out: "stopped\n" });
  expect(procs(p.id)).toEqual([]);
  await h.gone(p, "agent");
}, 30_000);

test("a cancelled thread, and an operator's stop, end it", async () => {
  const c = await on();
  const a = await h.preview(c.tokenFile);
  const b = await h.preview(c.tokenFile);
  const token = await createSession(env.ctx, ada.memberId, "cli");
  const res = await fetch(`${url}/v1/previews/${a.id}/stop`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  await h.gone(a, "person");
  expect(procs(b.id)).toHaveLength(3); // only the one asked for
  await w.threadVerb(env.ctx, ada, c.thread, "cancel");
  await h.gone(b, "thread_cancelled");
}, 30_000);

test("the hard and the idle limits end it with the server unreachable", async () => {
  const c = await on({ timing: { hard: 6_000, idle: 600_000 } });
  const p = await h.preview(c.tokenFile);
  h.down.on = true;
  await until(() => !procs(p.id).length, "the hard limit");
  expect((await row(p.id)).state).toBe("live"); // the server could not hear of it
  h.down.on = false;
  await h.gone(p, "expired");
  await h.stop();
  const d = await on({ timing: { idle: 700 } });
  const r = await h.mue(d.tokenFile, "preview", "start", "--json", "--cmd", "exec bun server.ts");
  const q = JSON.parse(r.out) as { id: string; port: number };
  h.down.on = true;
  await until(() => !procs(q.id).length, "the idle limit");
  h.down.on = false;
  await h.gone(q, "idle");
}, 40_000);

test("it ends when its command exits, though the command left children behind", async () => {
  const c = await on();
  const p = await h.preview(c.tokenFile, "sleep 900 & setsid sleep 900 & bun server.ts & sleep 2");
  await h.gone(p, "exited");
}, 30_000);

test("it ends when its directory is removed", async () => {
  const c = await on();
  mkdirSync(`${h.work}/tree`);
  const p = await h.preview(c.tokenFile, "cd tree && exec bun ../server.ts");
  rmSync(`${h.work}/tree`, { recursive: true });
  await h.gone(p, "worktree_gone");
}, 30_000);

test("a helper whose own temporary directory is deleted does not end it", async () => {
  const c = await on();
  const p = await h.preview(c.tokenFile, `(cd "$(mktemp -d)" && rmdir "$PWD" && exec sleep 900) & exec bun server.ts`);
  await Bun.sleep(300); // several ticks
  expect(await answers(p.port)).not.toBeNull();
  expect((await row(p.id)).state).toBe("live");
}, 30_000);

test("a server whose environment lost the mark goes live, stays live and is gone after a stop", async () => {
  const c = await on({ timing: { ready: 6_000 } });
  const p = await h.preview(c.tokenFile, "sleep 900 & exec env -u MUE_PREVIEW bun server.ts");
  await Bun.sleep(300); // several ticks: its port is still its own
  expect(await answers(p.port)).not.toBeNull();
  expect((await row(p.id)).state).toBe("live");
  const { pid } = JSON.parse(readFileSync(`${h.home}/previews.json`, "utf8")).running[0];
  expect(groupLives(pid)).toBe(true);
  expect((await h.mue(c.tokenFile, "preview", "stop", p.id)).code).toBe(0);
  expect(groupLives(pid)).toBe(false);
  await h.gone(p, "agent");
}, 30_000);

const SCOPES = !!Bun.which("systemd-run") && Bun.spawnSync(["systemd-run", "--user", "--scope", "--quiet", "--collect", "true"], { stdout: "ignore", stderr: "ignore", timeout: 5_000 }).exitCode === 0;
test.if(SCOPES)("in a systemd scope, so does one that left the group too", async () => {
  const c = await on({ timing: { ready: 6_000 } });
  const p = await h.preview(c.tokenFile, "setsid env -u MUE_PREVIEW bun server.ts & exec sleep 900");
  await Bun.sleep(300);
  expect((await row(p.id)).state).toBe("live");
  expect((await h.mue(c.tokenFile, "preview", "stop", p.id)).code).toBe(0);
  await h.gone(p, "agent");
}, 30_000);

test("a claim that runs below full-access starts none, and nothing is run", async () => {
  const c = await on({ mode: "auto" });
  const r = await h.mue(c.tokenFile, "preview", "start", "--cmd", "touch ran; exec bun server.ts");
  expect(r.code).toBe(5);
  expect(r.err).toContain("preview_runtime_mode: ");
  expect(r.err).toContain("this step runs at auto");
  expect(existsSync(`${h.work}/ran`)).toBe(false);
  expect(await env.sql`select 1 from previews where thread_id = ${c.thread}`).toHaveLength(0);
}, 30_000);

test("it ends when its thread's next claim runs on another wrapper", async () => {
  const c = await on();
  const p = await h.preview(c.tokenFile);
  await exit(c, "question");
  h.idle();
  const [ask] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${c.thread} and answered_at is null`;
  h.down.on = true; // its own wrapper takes nothing meanwhile
  await Bun.sleep(100);
  await w.answerAsk(env.ctx, ada, ask!.id, "that");
  await env.sql`update threads set resume_host_id = null, affinity_until = null where id = ${c.thread}`;
  const two = new Client(url, await createSession(env.ctx, ids["two"]!, "host"));
  await two.call("host.hello", {}, { version: "test", workspaces: ["monorepo"], runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }], capacity: 1 });
  let o: { claim_id?: string } = {};
  await until(async () => !!(o = await two.call("host.offer", {}, { wait_ms: 0, thread: c.thread })).claim_id, "the offer to the other wrapper");
  await two.call("claims.activate", { id: o.claim_id! });
  expect(await row(p.id)).toMatchObject({ state: "stopping", ended_reason: "claimed_elsewhere" });
  h.down.on = false;
  await h.gone(p, "claimed_elsewhere");
}, 30_000);

test("a drain, a bye and a revoked session end it; the wrapper stops with nothing left running", async () => {
  const c = await on();
  const p = await h.preview(c.tokenFile);
  await h.halt();
  expect(procs(p.id)).toEqual([]); // before the wrapper is gone
  await h.gone(p, "wrapper_stopped");
  // The next wrapper process is told of no preview, and offers the still-live claim its socket again.
  h.start();
  await until(() => existsSync(`${h.home}/claims/${c.claim}/preview-socket`), "the restored claim's socket");
  const q = await h.preview(c.tokenFile);
  await new Client(url, h.token).call("host.bye", {}, { reason: "drain" });
  await h.gone(q, "wrapper_stopped");
  await new Client(url, h.token).call("host.hello", {}, { version: "test", workspaces: ["monorepo"], runs: [], capacity: 1, previews: 2 });
  const r = await h.preview(c.tokenFile);
  await env.sql`update sessions set revoked_at = now() where member_id = ${ids["one"]!} and kind = 'host'`;
  await until(() => !procs(r.id).length, "the revoked wrapper's preview to end");
}, 40_000);

test("a suspended agent's previews end", async () => {
  const c = await on();
  const p = await h.preview(c.tokenFile);
  await people.suspend(env.ctx, ada, "one", true);
  try {
    await h.gone(p, "member_left");
  } finally {
    await people.suspend(env.ctx, ada, "one", false);
  }
}, 30_000);

test("what a killed wrapper left running is ended by the next one, and only that", async () => {
  const c = await on();
  const p = await h.preview(c.tokenFile);
  // As after SIGKILL: the record and the processes stay. An unrelated process now has a recorded PID.
  const was = readFileSync(`${h.home}/previews.json`, "utf8");
  await h.halt();
  const mark = (id: string) => Bun.spawn(["sleep", "900"], { detached: true, env: { MUE_PREVIEW: id }, stdout: "ignore", stderr: "ignore" });
  const left = mark(p.id);
  const other = mark("pv_other");
  const rec = JSON.parse(was).running[0];
  // One whose environment lost the mark: its recorded leader, by its start time, says the group is still the preview's.
  const unmarked = Bun.spawn(["sh", "-c", "sleep 900 & exec sleep 900"], { detached: true, env: {}, stdout: "ignore", stderr: "ignore" });
  writeFileSync(`${h.home}/previews.json`, JSON.stringify({ running: [
    { ...rec, pid: other.pid, scoped: false },
    { ...rec, id: "pv_unmarked", pid: unmarked.pid, born: bornAt(unmarked.pid), scoped: false },
  ], ended: [] }));
  mkdirSync(`${h.home}/s/${p.id}`, { recursive: true });
  h.start();
  await left.exited;
  await unmarked.exited;
  await until(() => !groupLives(unmarked.pid), "the rest of the unmarked group to end");
  await until(() => !existsSync(`${h.home}/s/${p.id}`), "its temporary directory to go");
  expect(procs("pv_other")).toHaveLength(1);
  other.kill();
  await until(() => JSON.parse(readFileSync(`${h.home}/previews.json`, "utf8")).ended.length === 0, "the end to be reported");
}, 30_000);

test("a command that never answers on $PORT fails clearly and leaves nothing running", async () => {
  const c = await on({ timing: { ready: 6_000, astray: 300 } });
  writeFileSync(`${h.work}/stray.ts`, `const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("x") }); console.log("ready on " + s.port);`);
  const start = (...args: string[]) => h.mue(c.tokenFile, "preview", "start", ...args);
  const stray = await start("--cmd", "sleep 900 & exec bun stray.ts");
  expect(stray.code).toBe(3);
  expect(stray.err).toMatch(/preview_not_ready: Nothing answered on 127\.0\.0\.1:47\d\d\d; the command listens on port \d+ instead/);
  expect(stray.err).toContain("  > ready on ");
  expect(stray.err).toContain("$PORT");
  const v6 = await start("--cmd", "BIND=::1 exec bun server.ts");
  expect(v6.err).toMatch(/preview_not_ready: Nothing answered on 127\.0\.0\.1:(47\d\d\d); the command listens on \[::1\]:\1 instead/);
  const died = await start("--cmd", "echo no such script >&2; exit 7");
  expect(died.err).toMatch(/preview_exited: The command ended \(exit code 7\) before it listened/);
  expect(died.err).toContain("  > no such script");
  const broken = await start("--cmd", "exec bun server.ts", "--ready-path", "/broken");
  expect(broken.err).toMatch(/is open, but \/broken answered 500/);
  const rows = await env.sql<{ id: string }[]>`select id from previews where thread_id = ${c.thread}`;
  expect(rows).toHaveLength(4);
  for (const { id } of rows) {
    await until(async () => (await row(id)).ended_reason === "start_failed", "the failed start to be recorded");
    expect(procs(id)).toEqual([]);
    expect(existsSync(`${h.home}/s/${id}`)).toBe(false);
  }
  // A start its agent gave up on is taken down too.
  const quit = Bun.spawn(["bun", MAIN, "preview", "start", "--cmd", "sleep 900"], { env: { ...process.env, MUE_SERVER: url, MUE_CLAIM_TOKEN_FILE: c.tokenFile }, stdout: "ignore", stderr: "ignore" });
  await until(async () => !!(await env.sql`select 1 from previews where thread_id = ${c.thread} and state = 'starting'`).length, "the start");
  quit.kill("SIGKILL");
  await until(async () => !(await env.sql`select 1 from previews where thread_id = ${c.thread} and state <> 'ended'`).length, "its end", 3_000);
}, 40_000);

test("a port that is only tried first is not ready until it stays open", async () => {
  const c = await on();
  writeFileSync(`${h.work}/tries.ts`, `import { createServer } from "node:net";
const port = Number(process.env.PORT);
const probe = createServer().listen(port, "127.0.0.1");
await Bun.sleep(200);
probe.close();
await Bun.sleep(400);
await import("./server.ts");`);
  await h.preview(c.tokenFile, "exec bun tries.ts"); // checks that it answers
}, 30_000);

test("a wrapper on too old a Bun says so, starts nothing, and works on", async () => {
  const said = spyOn(console, "log");
  try {
    const c = await on({ bun: "1.3.3" });
    await until(() => existsSync(`${h.home}/claims/${c.claim}/preview-socket`), "the socket");
    const r = await h.mue(c.tokenFile, "preview", "start", "--cmd", "touch ran; exec bun server.ts");
    expect(r.code).toBe(4);
    expect(r.err).toContain("previews_need_bun: This wrapper starts no preview: live previews need Bun 1.4.4 or later, and this is 1.3.3");
    expect(existsSync(`${h.work}/ran`)).toBe(false);
    expect(await env.sql`select 1 from previews where thread_id = ${c.thread}`).toHaveLength(0);
    expect(said.mock.calls.filter((l) => l.join(" ").includes("live previews stay off here"))).toHaveLength(1);
    expect((await exit(c, "done")).err).toBe("");
  } finally {
    said.mockRestore();
  }
}, 30_000);

test("a wrapper runs two at once; ending one frees its place", async () => {
  const c = await on();
  const starts = await Promise.all([1, 2, 3].map(() => h.mue(c.tokenFile, "preview", "start", "--json", "--cmd", "exec bun server.ts")));
  expect(starts.map((r) => r.code).sort()).toEqual([0, 0, 4]);
  expect(starts.find((r) => r.code)!.err).toContain("preview_cap: This wrapper already runs 2 previews, its limit");
  const [a] = starts.filter((r) => !r.code).map((r) => JSON.parse(r.out) as { id: string });
  expect((await h.mue(c.tokenFile, "preview", "stop", a!.id)).code).toBe(0);
  await h.preview(c.tokenFile);
  expect((await env.sql<{ previews: number }[]>`select (adverts->>'previews')::int previews from hosts where id = ${ids["one"]!}`)[0]!.previews).toBe(2);
}, 30_000);

test("off, nothing listens and a start is refused with the reason; turned off, what runs ends", async () => {
  h = await wrapper();
  const c = await h.claimed();
  await Bun.sleep(150);
  expect(existsSync(`${h.home}/claims/${c.claim}/preview-socket`)).toBe(false);
  expect(readdirSync(`${h.home}/s`).filter((n) => n.endsWith(".sock"))).toEqual([]);
  const off = await h.mue(c.tokenFile, "preview", "start", "--cmd", "exec bun server.ts");
  expect(off.code).toBe(4);
  expect(off.err).toContain("previews_off");
  expect(off.err).toContain("MUE_PREVIEW_DOMAIN");
  expect(await env.sql`select 1 from previews where thread_id = ${c.thread}`).toHaveLength(0);
  env.ctx.previewDomain = "previews.test";
  await until(() => existsSync(`${h.home}/claims/${c.claim}/preview-socket`), "the socket once previews are on");
  const p = await h.preview(c.tokenFile);
  delete env.ctx.previewDomain;
  await h.gone(p, "off");
  expect(existsSync(`${h.home}/claims/${c.claim}/preview-socket`)).toBe(false);
}, 30_000);

test("another claim's token gets nothing from a claim's socket", async () => {
  const c = await on();
  const other = await h.claimed();
  const p = await h.preview(c.tokenFile);
  const unix = readFileSync(`${h.home}/claims/${c.claim}/preview-socket`, "utf8");
  const ask = (path: string, tokenFile: string, sock = unix) => fetch(`http://wrapper${path}`, { unix: sock, method: "POST", headers: { authorization: `Bearer ${readFileSync(tokenFile, "utf8")}` }, body: JSON.stringify({ id: p.id, cmd: "true" }) } as RequestInit);
  expect((await ask("/start", other.tokenFile)).status).toBe(401);
  // Nor may the other claim stop or annotate this thread's preview over its own socket.
  const own = readFileSync(`${h.home}/claims/${other.claim}/preview-socket`, "utf8");
  expect((await ask("/stop", other.tokenFile, own)).status).toBe(404);
  expect((await ask("/notes", other.tokenFile, own)).status).toBe(404);
  expect((await h.mue(other.tokenFile, "preview", "stop", p.id)).code).toBe(5);
  expect(procs(p.id)).toHaveLength(3);
}, 30_000);
