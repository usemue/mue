// What keeps a live preview safe: who may run one, what it gets, what reaches it, and that it ends with their access, at
// its limits and with its wrapper. `bun run check` runs these for every change, so a test that guards such a rule goes
// here. The rest are in previews-live.test.ts, in the slow lane.
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { bornAt } from "../src/host/previews.ts";
import * as people from "../src/server/people.ts";
import { ada, answers, env, exit, groupLives, h, ids, off, on, procs, row, tunnels, until, usePreviews } from "./support/previews.ts";

usePreviews();

test("a claim that runs below full-access starts none, and nothing is run", async () => {
  const c = await on({ mode: "auto" });
  const r = await h.mue(c.tokenFile, "preview", "start", "--cmd", "touch ran; exec bun server.ts");
  expect(r.code).toBe(5);
  expect(r.err).toContain("preview_runtime_mode: ");
  expect(r.err).toContain("this step runs at auto");
  expect(existsSync(`${h.work}/ran`)).toBe(false);
  expect(await env.sql`select 1 from previews where thread_id = ${c.thread}`).toHaveLength(0);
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

test("a revoked session ends its wrapper's preview", async () => {
  const c = await on();
  const p = await h.preview(c.tokenFile);
  await env.sql`update sessions set revoked_at = now() where member_id = ${ids["one"]!} and kind = 'host'`;
  await until(() => !procs(p.id).length, "the revoked wrapper's preview to end");
}, 30_000);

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
  await until(() => tunnels.open(ids["one"]!, "pv_any") === null, "the tunnel to close"); // open only while one is live
}, 30_000);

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

// On a slow machine the limit may pass before the start is done, or the server is down: it ends for the same reason.
test.each([["expired", { hard: 1_000 }], ["idle", { idle: 500 }]] as const)("with the server unreachable, its wrapper still ends it at its limit: %s", async (reason, timing) => {
  const c = await on({ timing });
  await h.mue(c.tokenFile, "preview", "start", "--cmd", "exec bun server.ts");
  h.down.on = true;
  const [p] = await env.sql<{ id: string }[]>`select id from previews where thread_id = ${c.thread}`;
  await until(() => !procs(p!.id).length, "the limit");
  h.down.on = false;
  await until(async () => (await row(p!.id)).state === "ended", "the server to know");
  expect((await row(p!.id)).ended_reason).toBe(reason);
}, 30_000);

test("a server whose environment lost the mark goes live, stays live and is gone after a stop", async () => {
  const c = await on({ timing: { ready: 6_000, tick: 50 } });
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
  const c = await on({ timing: { ready: 6_000, tick: 50 } });
  const p = await h.preview(c.tokenFile, "setsid env -u MUE_PREVIEW bun server.ts & exec sleep 900");
  await Bun.sleep(300); // several ticks
  expect((await row(p.id)).state).toBe("live");
  expect((await h.mue(c.tokenFile, "preview", "stop", p.id)).code).toBe(0);
  await h.gone(p, "agent");
}, 30_000);

test("what a killed wrapper left running is ended by the next one, and only that", async () => {
  const c = await on();
  const p = await h.preview(c.tokenFile);
  // As after SIGKILL: the record and the processes stay. An unrelated process now has a recorded PID.
  const was = readFileSync(`${h.home}/previews.json`, "utf8");
  await h.halt();
  expect(procs(p.id)).toEqual([]); // one that stops leaves nothing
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

test("off, nothing listens and a start is refused with the reason", async () => {
  const c = await off();
  await Bun.sleep(150);
  expect(existsSync(`${h.home}/claims/${c.claim}/preview-socket`)).toBe(false);
  expect(readdirSync(`${h.home}/s`).filter((n) => n.endsWith(".sock"))).toEqual([]);
  const refused = await h.mue(c.tokenFile, "preview", "start", "--cmd", "exec bun server.ts");
  expect(refused.code).toBe(4);
  expect(refused.err).toContain("previews_off");
  expect(refused.err).toContain("MUE_PREVIEW_DOMAIN");
  expect(await env.sql`select 1 from previews where thread_id = ${c.thread}`).toHaveLength(0);
}, 30_000);
