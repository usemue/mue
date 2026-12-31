// What the live preview tests share: a real server, the real wrapper (`serve`, with T3 stubbed), the real CLI and real
// processes. A test file calls `usePreviews()` once.
import { afterAll, afterEach, beforeAll, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createBunWebSocket } from "hono/bun";
import type { Actor } from "../../src/domain/access.ts";
import { PREVIEW_BUN } from "../../src/domain/previews.ts";
import { Client } from "../../src/cli/client.ts";
import { serve, type HostT3 } from "../../src/host/main.ts";
import type { PREVIEW_TIMING } from "../../src/host/previews.ts";
import { createSession } from "../../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../../src/server/config.ts";
import { buildApp } from "../../src/server/http.ts";
import { Tunnels } from "../../src/server/preview-gateway.ts";
import * as w from "../../src/server/work.ts";
import { testEnv, type TestEnv } from "../../src/testkit.ts";

export const MAIN = new URL("../../src/cli/main.ts", import.meta.url).pathname;
const RUN = { adapter: "t3code", workspace: "monorepo", provider: "claudeAgent", model: "claude-opus-5-5", effort: "high" };
const member = (key: string, extra = "") => `id: mb_01prv${key.padEnd(21, "0")}\nname: ${key}\nkind: agent\nrole: member\nteams: [agents]\n${extra}`;

export let env: TestEnv;
let server: ReturnType<typeof Bun.serve>;
export let url: string;
export let ada: Actor;
export const tunnels = new Tunnels();
export const ids: Record<string, string> = {};

/** The server, its database and what follows each test, for the file that calls it. */
export function usePreviews(): void {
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
  afterEach(async () => {
    await h?.stop();
    for (const t of await env.sql<{ id: string }[]>`select id from threads where state in ('ready', 'blocked', 'waiting', 'claimed')`) await w.threadVerb(env.ctx, ada, t.id, "cancel").catch(() => {});
    delete env.ctx.previewDomain;
  });
}

/** Processes carrying this preview's mark, read here rather than through the code under test. */
export const procs = (id: string) => readdirSync("/proc").filter((n) => /^\d+$/.test(n)).filter((n) => {
  try {
    return readFileSync(`/proc/${n}/environ`, "latin1").split("\0").includes(`MUE_PREVIEW=${id}`);
  } catch {
    return false;
  }
});
/** Whether anything is left of the process group `pid` leads. */
export const groupLives = (pid: number) => {
  try {
    return process.kill(-pid, 0);
  } catch {
    return false;
  }
};
export const answers = (port: number) => fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1_000) }).then((r) => r.json().catch(() => ({})) as Promise<Record<string, string>>, () => null);
export async function until(check: () => boolean | Promise<boolean>, what: string, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; !(await check());) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}
export const row = async (id: string) => (await env.sql<{ state: string; ended_reason: string | null; port: number | null; host_id: string }[]>`select state, ended_reason, port, host_id from previews where id = ${id}`)[0]!;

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
  // A tick reads all of /proc, up to 70 ms on a busy machine, in this process: every 50 ms left the server's queries seconds behind.
  const start = () => {
    drain = new AbortController();
    serving = serve({
      conf: { server: url, t3: { url: "http://t3.test" }, runtime_mode: o.mode ?? "full-access", capacity: 4, ...(o.previews === undefined ? {} : { previews: o.previews }) },
      c, t3, home, scratch: `${home}/s`, signal: drain.signal, timing: { beat: 60, idlePoll: 5, idleWait: 2_000, retry: 20 }, previewTiming: { tick: 200, poll: 25, grace: 400, ...o.timing }, bun: o.bun ?? PREVIEW_BUN,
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

export let h: Wrapper;
/** A wrapper runs a claim. */
export async function off(o: Parameters<typeof wrapper>[0] = {}) {
  h = await wrapper(o);
  return h.claimed();
}
/** The same, with previews on. */
export async function on(o: Parameters<typeof wrapper>[0] = {}) {
  env.ctx.previewDomain = "previews.test";
  return off(o);
}
export const exit = (c: { thread: string; tokenFile: string }, name: "done" | "question") => {
  writeFileSync(`${h.home}/ask.yaml`, "body: Is it right?\n");
  return h.mue(c.tokenFile, "exit", name, "--thread", c.thread, "--summary", "s", ...(name === "question" ? ["--ask-file", `${h.home}/ask.yaml`] : []));
};
