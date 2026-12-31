// Live previews (ADR 0022) end to end, on the set-up of support/previews.ts. A preview outlives the claim that started it
// when its thread only waits, and leaves no process, port or directory behind once anything ends it. The tests
// that guard who may run or reach one, and what it gets, are in previews-access.test.ts.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { PREVIEW_BUN } from "../src/domain/previews.ts";
import { Client } from "../src/cli/client.ts";
import { createSession } from "../src/server/auth.ts";
import { previewGateway, type Tunnels } from "../src/server/preview-gateway.ts";
import * as w from "../src/server/work.ts";
import { ada, answers, env, exit, h, ids, MAIN, off, on, procs, row, tunnels, until, url, usePreviews } from "./support/previews.ts";

const VITE = new URL("../node_modules/vite/bin/vite.js", import.meta.url).pathname;

usePreviews();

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
  const c = await on({ timing: { tick: 50 } });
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
  const c = await on({ timing: { tick: 50 } });
  const p = await h.preview(c.tokenFile, `(cd "$(mktemp -d)" && rmdir "$PWD" && exec sleep 900) & exec bun server.ts`);
  await Bun.sleep(300); // several ticks
  expect(await answers(p.port)).not.toBeNull();
  expect((await row(p.id)).state).toBe("live");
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

test("a drain and a bye end it; the wrapper stops with nothing left running", async () => {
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
}, 40_000);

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

test("turned on, a claim gets its socket; turned off, what runs ends", async () => {
  const c = await off();
  env.ctx.previewDomain = "previews.test";
  await until(() => existsSync(`${h.home}/claims/${c.claim}/preview-socket`), "the socket once previews are on");
  const p = await h.preview(c.tokenFile);
  delete env.ctx.previewDomain;
  await h.gone(p, "off");
  expect(existsSync(`${h.home}/claims/${c.claim}/preview-socket`)).toBe(false);
}, 30_000);
