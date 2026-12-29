// Connecting the machine a person's own agent runs on (ADR 0027, "Setting it up"): the public guide and prompt hold no
// secret; a machine asks without signing in, within bounds; only a person, in their browser, approves it for their own
// agent; and the machine collects one wrapper session, once.
import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { parse } from "yaml";
import type { Actor } from "../src/domain/access.ts";
import { compile } from "../src/domain/config.ts";
import type { Problem } from "../src/domain/problem.ts";
import { connect, type ConnectDeps } from "../src/host/connect.ts";
import { keepT3SignIn, renewedT3Token } from "../src/host/main.ts";
import { T3 } from "../src/host/t3.ts";
import { installService, removeService, serviceFile, serviceStatus, type Exec, type ServiceSpec } from "../src/host/service.ts";
import { answerConnect, askToConnect, collectConnect, MAX_ASK_BYTES, viewConnect } from "../src/server/agent-connect.ts";
import { authenticate, createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft, snapshotFor } from "../src/server/config.ts";
import { buildApp } from "../src/server/http.ts";
import { agentGuide, setupPrompt } from "../src/server/install.ts";
import { dropOwnAgentSetup, myAgent } from "../src/server/own-agents.ts";
import * as people from "../src/server/people.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { afterSignIn } from "../src/web/after-sign-in.ts";

let env: TestEnv;
let ada: Actor, bea: Actor, cal: Actor;
let app: ReturnType<typeof buildApp>;
const id = (h: string) => env.snap.byHandle.get(h)!;
const code = async (p: Promise<unknown>) => p.then(() => "ok", (e) => (e as Problem).code);
const refresh = async () => (env.snap = await active(env.ctx));
const INSTALL = (on: string) => `${env.snap.files["ops/installation.yaml"]!.replace(/^own_agents:[\s\S]*$/m, "").trimEnd()}\n${on}`;
const ON = "own_agents:\n  kinds: [assistant]\n";
async function merge(changes: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, changes, "agent connect test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  await refresh();
}
const RUNS = [{ provider: "codex", model: "gpt-6", efforts: ["medium", "high"] }, { provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }];
const BODY = { name: "beas-laptop", os: "darwin", arch: "arm64", runtime_mode: "full-access", runs: RUNS, workspaces: ["home", "notes"] };
const ask = async (body: Record<string, unknown> = BODY, client = "203.0.113.7") => {
  const r = await askToConnect(env.ctx, body, client);
  return { ...r, code: new URL(r.url).searchParams.get("code")! };
};
const YES = { approve: true, run: "codex:gpt-6:high", workspace: "notes" };
const post = (path: string, body: string, token?: string) => app.request(path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body });

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada");
  await merge({
    ...Object.fromEntries(["bea", "cal"].map((h) => [`people/members/${h}.yaml`, `id: mb_o${h}\nname: ${h}\nkind: human\nrole: member\n`])),
    "ops/installation.yaml": INSTALL(ON),
  });
  [bea, cal] = ["bea", "cal"].map((h) => ({ memberId: id(h), sessionKind: "browser" })) as [Actor, Actor];
});
beforeEach(async () => { await env.sql`delete from agent_connects`; });
afterAll(() => env.close());

describe("the guide and the prompt", () => {
  test("the guide is public and versioned, names this server, and takes no secret from the request", async () => {
    const r = await app.request("/install/agent.md?ticket=private-ticket");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/markdown");
    expect(r.headers.get("set-cookie")).toBeNull();
    const text = await r.text();
    for (const x of ["Guide version: 1", "http://test/cli/install.sh", "mue host connect --server 'http://test'", "mue host connect --wait", "Never use `sudo`", "WSL", "t3 service install"]) expect(text).toContain(x);
    for (const x of ["private-ticket", "--ticket", "mue login", "administrators\n", "If this machine will not do"]) expect(text).not.toContain(x);
    expect(text).toBe(agentGuide("http://test"));
  });

  test("every command finds mue and t3 in a fresh shell each, a second run too", () => {
    const text = agentGuide("http://test"), path = /Put `(export PATH=[^`]+)` before every command below/.exec(text)![1]!;
    const steps = [...text.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1]!);
    expect(steps[0]).toStartWith(`${path}\nuname`);
    const home = mkdtempSync(`${tmpdir()}/mue-guide-`);
    try {
      for (const [dir, cmd] of [[".local/bin", "mue"], [".t3/bin", "t3"]] as const) {
        mkdirSync(`${home}/${dir}`, { recursive: true });
        writeFileSync(`${home}/${dir}/${cmd}`, `#!/bin/sh\necho "${cmd} $*"\n`, { mode: 0o755 });
      }
      const sh = (cmd: string) => Bun.spawnSync(["/bin/sh", "-c", cmd], { env: { HOME: home, PATH: "/usr/bin:/bin" } }).stdout.toString();
      expect(sh(steps[0]!)).toContain("mue version");
      expect(sh(`${path}; mue host status`)).toBe("mue host status\n");
      expect(sh(`${path}; t3 service install`)).toBe("t3 service install\n");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("undoing deletes only what this set-up added: not a kept agent's folder, nor the mue it runs with", () => {
    const text = agentGuide("http://test"), undo = text.slice(text.indexOf("**To undo it:**"));
    expect(text).toContain("add this one, put\n  `MUE_HOST_HOME=~/.mue/host-own`");
    expect(undo).toContain("with the same `MUE_HOST_HOME` as before");
    expect(undo).toMatch(/If it fails, the agent may\s+still run: show the error, and delete nothing/);
    expect(undo).toMatch(/If you set `MUE_HOST_HOME=~\/\.mue\/host-own`, delete `~\/\.mue\/host-own` instead and leave\s+`~\/\.mue\/host`, which is the agent they kept/);
    expect(undo).toMatch(/`~\/\.local\/bin\/mue`, only if step 2 installed it and nothing else uses it/);
    expect(undo).toContain("loginctl disable-linger");
    // Whether step 2 installed it is known: an installed mue is upgraded, never installed over.
    expect(text).toContain("If step 1 found `mue`, do not install it again");
  });

  test("an administrator's guidance and local_first are added; cloud is refused, saying why", async () => {
    await merge({ "ops/installation.yaml": INSTALL(`${ON}  policy: local_first\n  setup_guidance: |\n    Use the "assistant" folder.\n`) });
    const text = await (await app.request("/install/agent.md")).text();
    expect(text).toContain("## If this machine will not do");
    expect(text).toEndWith("## From this server's administrators\n\nUse the \"assistant\" folder.\n");
    expect(await myAgent(env.ctx, cal)).toMatchObject({ enabled: true, policy: "local_first", agent: null });
    await merge({ "ops/installation.yaml": INSTALL(ON) });
    expect(await myAgent(env.ctx, cal)).toMatchObject({ policy: "local_only", setup_prompt: setupPrompt("http://test") });
    const refused = (on: string) => {
      try {
        compile("cf_x", { ...env.snap.files, "ops/installation.yaml": INSTALL(on) });
        return "";
      } catch (e) {
        return JSON.stringify((e as { invalid?: unknown }).invalid);
      }
    };
    expect(refused(`${ON}  policy: cloud\n`)).toContain("needs a cloud runner");
    expect(refused(`${ON}  policy: anywhere\n`)).not.toBe("");
    expect(refused(`${ON}  setup_guidance: "${"x".repeat(4_001)}"\n`)).toContain("at most 4000 characters");
  });

  test("the prompt names the guide and nothing else", () => {
    expect(setupPrompt("https://mue.example.com/")).toBe("Set up my Mue agent on this machine. Read https://mue.example.com/install/agent.md and follow it. Tell me before you install anything.");
  });
});

describe("a machine asks", () => {
  test("without signing in; what is kept holds neither the link's code nor the machine's secret", async () => {
    const r = await post("/v1/host/connect", JSON.stringify(BODY));
    expect(r.status).toBe(200);
    const a = (await r.json()) as { url: string; check: string; secret: string; expires_in_s: number };
    expect(a.url).toStartWith("http://test/agent/connect?code=");
    expect(a.check).toMatch(/^[A-Z0-9]{2}-[A-Z0-9]{2}$/);
    expect(a.expires_in_s).toBe(900);
    const row = JSON.stringify(await env.sql`select * from agent_connects`);
    expect(row).toContain("beas-laptop");
    expect(row).not.toContain(a.secret);
    expect(row).not.toContain(new URL(a.url).searchParams.get("code")!);
    expect(a.url).not.toContain(a.secret);
  });

  test("a body that is too large, or not an offer, is refused and keeps nothing", async () => {
    expect((await post("/v1/host/connect", JSON.stringify({ ...BODY, pad: "x".repeat(MAX_ASK_BYTES) }))).status).toBe(413);
    for (const body of ["", "null", "[]", "{", "{}", JSON.stringify({ ...BODY, runs: "x" }), JSON.stringify({ ...BODY, runs: [null] }), JSON.stringify({ ...BODY, runs: [{ provider: "p", model: "m", efforts: "high" }] }), JSON.stringify({ ...BODY, workspaces: [{}] }), JSON.stringify({ ...BODY, workspaces: ["a\nb"] })]) {
      expect((await post("/v1/host/connect", body)).status).toBe(422);
    }
    expect(await code(ask({ ...BODY, runs: [] }))).toBe("nothing_offered");
    expect(await code(ask({ ...BODY, workspaces: [] }))).toBe("nothing_offered");
    expect(await code(ask({ ...BODY, runs: [{ provider: "p", model: "m", efforts: Array(2_001).fill("e") }] }))).toBe("bad_field");
    expect(await code(ask({ ...BODY, run: "codex:gpt-7:high" }))).toBe("run_not_offered");
    expect(await code(ask({ ...BODY, workspace: "elsewhere" }))).toBe("workspace_not_offered");
    expect(await env.sql`select 1 from agent_connects`).toHaveLength(0);
  });

  test("half a surrogate pair in anything it says is refused, never a server error; a name is cut between characters", async () => {
    const half = "x\ud83d";
    for (const over of [{ name: half }, { os: half }, { arch: half }, { runtime_mode: half }, { workspaces: [half] }, { workspaces: ["home"], workspace: half }, { run: half }, { runs: [{ provider: half, model: "m" }] }, { runs: [{ provider: "p", model: half }] }, { runs: [{ provider: "p", model: "m", efforts: [half] }] }]) {
      expect((await post("/v1/host/connect", JSON.stringify({ ...BODY, ...over }))).status).toBe(422);
    }
    expect(await env.sql`select 1 from agent_connects`).toHaveLength(0);
    expect((await post("/v1/host/connect", JSON.stringify({ ...BODY, name: `${"a".repeat(99)}😀😀` }))).status).toBe(200);
    expect((await env.sql<{ name: string }[]>`select machine->>'name' as name from agent_connects`)[0]!.name).toBe(`${"a".repeat(99)}😀`);
  });

  test("where own agents are off and nobody has one, asking is refused and keeps nothing", async () => {
    await merge({ "ops/installation.yaml": INSTALL("") });
    expect([...env.snap.members.values()].filter((m) => m.own_agent_of)).toEqual([]);
    const r = await post("/v1/host/connect", JSON.stringify(BODY));
    expect([r.status, ((await r.json()) as { code: string }).code]).toEqual([409, "no_own_agents"]);
    expect(await env.sql`select 1 from agent_connects`).toHaveLength(0);
    await merge({ "ops/installation.yaml": INSTALL(ON) });
  });

  test("what it calls itself is cleaned and cut short", async () => {
    const a = await ask({ ...BODY, name: `ev\u202eil\n${"x".repeat(500)}`, os: 7 });
    const v = await viewConnect(env.ctx, bea, a.code);
    expect(v.machine.name).toStartWith("evilxxx");
    expect(v.machine.name).toHaveLength(100);
    expect(v.machine.os).toBe("");
  });

  test("live asks are capped for one address and in all, at once too, and expired ones make room", async () => {
    const many = await Promise.all(Array.from({ length: 25 }, () => code(ask())));
    expect(many.filter((x) => x === "ok")).toHaveLength(20);
    expect(many.filter((x) => x === "too_many_connects")).toHaveLength(5);
    expect(await code(ask(BODY, "203.0.113.8"))).toBe("ok");
    await env.sql`insert into agent_connects (id, code_hash, secret_hash, check_code, machine, offers, client, expires_at)
                  select 'ac_' || n, 'c' || n, 's' || n, 'x', '{}', '{}', 'c' || n, now() + interval '1 minute' from generate_series(1, 479) n`;
    expect(await code(ask(BODY, "203.0.113.9"))).toBe("too_many_connects");
    await env.sql`update agent_connects set expires_at = now() - interval '1 second'`;
    expect(await code(ask())).toBe("ok");
    expect(await env.sql`select 1 from agent_connects`).toHaveLength(1);
  });
});

describe("the person approves", () => {
  test("only a person, in their own browser session; the CLI, a claim, a chat, a lead and an agent may not", async () => {
    const a = await ask();
    const notThem: Actor[] = [{ ...bea, sessionKind: "cli" }, { ...bea, sessionKind: "claim" }, { ...bea, sessionKind: "connector", via: "slack" }, { ...bea, sessionKind: "cli", leadSession: true }, { ...bea, untrusted: true }, { memberId: id("claude"), sessionKind: "browser" }];
    for (const who of notThem) expect(await code(answerConnect(env.ctx, who, { code: a.code, ...YES }))).toBe("forbidden");
    for (const who of notThem.slice(1)) expect(await code(viewConnect(env.ctx, who, a.code))).toBe("forbidden");
    expect((await app.request(`/v1/me/agent/connect?code=${a.code}`)).status).toBe(401);
    expect((await post("/v1/me/agent/connect", JSON.stringify({ code: a.code, ...YES }), await createSession(env.ctx, bea.memberId, "cli"))).status).toBe(403);
    expect(await collectConnect(env.ctx, a.secret, null)).toEqual({ state: "waiting" });
    expect(env.snap.byHandle.has("bea-agent")).toBe(false);
  });

  test("they see which machine asks; a wrong choice or code changes nothing; approved, it connects once, as that agent's wrapper", async () => {
    const a = await ask({ ...BODY, run: "codex:gpt-6:high", workspace: "notes" });
    expect(await viewConnect(env.ctx, bea, a.code)).toMatchObject({
      state: "waiting", check: a.check, from: "203.0.113.7", agent: null, machine: { name: "beas-laptop", os: "darwin", runtime_mode: "full-access", run: "codex:gpt-6:high", workspace: "notes" },
      runs: ["codex:gpt-6:medium", "codex:gpt-6:high", "claudeAgent:claude-opus-5-5:high"], workspaces: ["home", "notes"],
    });
    expect(await code(answerConnect(env.ctx, bea, { code: a.code, ...YES, run: "codex:gpt-7:high" }))).toBe("run_not_offered");
    expect(await code(answerConnect(env.ctx, bea, { code: a.code, ...YES, workspace: "" }))).toBe("workspace_not_offered");
    expect(await code(answerConnect(env.ctx, bea, { code: a.secret, ...YES }))).toBe("connect_gone");
    expect(await code(collectConnect(env.ctx, a.code, null))).toBe("connect_gone");
    await refresh();
    expect(env.snap.byHandle.has("bea-agent")).toBe(false);

    expect(await answerConnect(env.ctx, bea, { code: a.code, ...YES })).toMatchObject({ state: "approved", agent: { handle: "bea-agent", replaces: false } });
    await refresh();
    // Someone else with the link, or a second answer, changes nothing.
    expect(await code(viewConnect(env.ctx, cal, a.code))).toBe("connect_gone");
    expect(await code(answerConnect(env.ctx, cal, { code: a.code, ...YES }))).toBe("connect_gone");
    expect(await code(answerConnect(env.ctx, bea, { code: a.code, approve: false }))).toBe("connect_gone");
    // Approving alone gives nothing out yet.
    expect((await myAgent(env.ctx, bea)).agent!.run).toBeNull();

    const both = await Promise.allSettled([collectConnect(env.ctx, a.secret, "beas-laptop"), collectConnect(env.ctx, a.secret, "beas-laptop")]);
    const got = both.flatMap((x) => (x.status === "fulfilled" && x.value.state === "connected" ? [x.value] : []));
    expect(got).toHaveLength(1);
    expect(got[0]!.handle).toBe("bea-agent");
    const s = await authenticate(env.ctx, got[0]!.token);
    expect([s.kind, s.actor.memberId, s.hostId]).toEqual(["host", id("bea-agent"), id("bea-agent")]);
    expect((await myAgent(env.ctx, bea)).agent!.run).toMatchObject({ key: "codex:gpt-6:high", workspace: "notes" });
    expect((await viewConnect(env.ctx, bea, a.code)).state).toBe("connected");
    expect(await code(collectConnect(env.ctx, a.secret, null))).toBe("connect_gone");
  });

  test("approving what this server cannot use is a 422 with a sentence for the person, and keeps nothing", async () => {
    const token = await createSession(env.ctx, cal.memberId, "browser");
    const odd = [{ adapter: "factory", provider: "default", model: "m" }, { adapter: "claude-code", provider: "default", model: "m" }, { adapter: "nobody", provider: "p", model: "m" }, { provider: "codex", model: "any" }, { provider: "codex", model: "two words" }];
    const a = await ask({ ...BODY, runs: [...RUNS, ...odd], workspaces: ["home", "any"] });
    const { runs } = await viewConnect(env.ctx, cal, a.code);
    const wrong = [...runs.slice(3).map((run) => ({ run, workspace: "home", ui: "Mue cannot start that model" })), { run: runs[0]!, workspace: "any", ui: "Mue cannot use a workspace named" }];
    expect(wrong).toHaveLength(6);
    for (const { run, workspace, ui } of wrong) {
      const r = await post("/v1/me/agent/connect", JSON.stringify({ code: a.code, approve: true, run, workspace }), token);
      expect([run, workspace, r.status]).toEqual([run, workspace, 422]);
      expect(((await r.json()) as { ui: string }).ui).toStartWith(ui);
    }
    expect((await active(env.ctx)).byHandle.has("cal-agent")).toBe(false);
    expect(await env.sql`select 1 from agent_connects where approved_by is null and run is null`).toHaveLength(1);
    expect((await viewConnect(env.ctx, cal, a.code)).state).toBe("waiting");
  });

  test("the machine it ran on stays connected, with its choice, until the new one collects; then it is signed out", async () => {
    const one = await ask();
    await answerConnect(env.ctx, bea, { code: one.code, ...YES });
    const first = (await collectConnect(env.ctx, one.secret, null)) as { token: string };
    await env.sql`update hosts set adverts = ${env.sql.json({ runs: RUNS, workspaces: ["home", "notes"], capacity: 1 } as never)}, last_seen_at = now(), leads = true where id = ${id("bea-agent")}`;
    const two = await ask();
    expect((await viewConnect(env.ctx, bea, two.code)).agent).toEqual({ handle: "bea-agent", replaces: true });
    await answerConnect(env.ctx, bea, { code: two.code, approve: true, run: "claudeAgent:claude-opus-5-5:high", workspace: "home" });
    expect((await authenticate(env.ctx, first.token)).kind).toBe("host");
    expect((await myAgent(env.ctx, bea)).agent!.run!.key).toBe("codex:gpt-6:high");
    const second = (await collectConnect(env.ctx, two.secret, null)) as { token: string };
    expect(await code(authenticate(env.ctx, first.token))).toBe("unauthenticated");
    expect((await authenticate(env.ctx, second.token)).kind).toBe("host");
    expect((await myAgent(env.ctx, bea)).agent!.run!.key).toBe("claudeAgent:claude-opus-5-5:high");
  });

  test("turned down, expired, or its person suspended since: nothing to collect", async () => {
    const no = await ask();
    expect((await answerConnect(env.ctx, bea, { code: no.code, approve: false })).state).toBe("refused");
    expect(await code(collectConnect(env.ctx, no.secret, null))).toBe("connect_refused");
    expect(await code(answerConnect(env.ctx, bea, { code: no.code, ...YES }))).toBe("connect_gone");

    const old = await ask();
    await env.sql`update agent_connects set expires_at = now() - interval '1 second' where check_code = ${old.check}`;
    expect(await code(viewConnect(env.ctx, bea, old.code))).toBe("connect_gone");
    expect(await code(answerConnect(env.ctx, bea, { code: old.code, ...YES }))).toBe("connect_gone");
    expect(await code(collectConnect(env.ctx, old.secret, null))).toBe("connect_gone");

    const mine = await ask();
    await answerConnect(env.ctx, bea, { code: mine.code, ...YES });
    await people.suspend(env.ctx, ada, "bea", true);
    expect(await code(collectConnect(env.ctx, mine.secret, null))).toBe("own_agent_suspended");
    expect(await env.sql`select 1 from sessions where member_id = ${id("bea-agent")} and revoked_at is null`).toHaveLength(0);
    await people.suspend(env.ctx, ada, "bea", false);
  });

  test("where own agents are off, nobody gets one by approving a machine; who has one still connects its machine", async () => {
    await merge({ "ops/installation.yaml": INSTALL("") });
    const a = await ask();
    expect(await code(answerConnect(env.ctx, cal, { code: a.code, ...YES }))).toBe("no_own_agents");
    expect(await answerConnect(env.ctx, bea, { code: a.code, ...YES })).toMatchObject({ state: "approved", agent: { handle: "bea-agent" } });
    expect(await collectConnect(env.ctx, a.secret, null)).toMatchObject({ state: "connected", handle: "bea-agent" });
    await merge({ "ops/installation.yaml": INSTALL(ON) });
  });
});

describe("mue host connect", () => {
  test("on a machine with T3 Code: --check sends nothing; it prints the link and returns; --wait collects, privately", async () => {
    const root = mkdtempSync(`${tmpdir()}/mue-connect-`);
    const repo = `${root}/notes`;
    mkdirSync(`${repo}/.git`, { recursive: true });
    // T3 Code, as far as an advert needs it: its projects over HTTP, its providers over the socket.
    const t3 = Bun.serve<undefined>({
      port: 0,
      fetch(req, srv) {
        const path = new URL(req.url).pathname;
        if (path !== "/ws" && req.headers.get("authorization") !== "Bearer t3-session") return new Response("no", { status: 401 });
        if (path === "/ws") return srv.upgrade(req) ? undefined : new Response("no", { status: 400 });
        if (path === "/api/auth/websocket-ticket") return Response.json({ ticket: "t" });
        return Response.json({ projects: [{ id: "p", title: "notes", workspaceRoot: repo, archivedAt: null }] });
      },
      websocket: {
        message(ws, m) {
          const { id: requestId } = JSON.parse(String(m)) as { id: string };
          ws.send(JSON.stringify({ _tag: "Exit", requestId, exit: { _tag: "Success", value: { providers: [{ instanceId: "codex", enabled: true, status: "ready", models: [{ slug: "gpt-6", capabilities: { optionDescriptors: [{ id: "effort", options: [{ id: "high" }] }] } }] }] } } }));
        },
      },
    });
    const server = Bun.serve({ port: 0, fetch: (req, srv) => app.fetch(req, srv) });
    const url = server.url.origin;
    try {
      // The command-line installer's place for `t3`: no desktop app here.
      mkdirSync(`${root}/.local/bin`, { recursive: true });
      writeFileSync(`${root}/.local/bin/t3`, "#!/bin/sh\necho t3-session\n");
      chmodSync(`${root}/.local/bin/t3`, 0o755);
      const home = `${root}/host`;
      const mue = async (...args: string[]) => {
        const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, "host", ...args], { env: { PATH: process.env["PATH"]!, HOME: root, MUE_CONFIG_DIR: root, MUE_HOST_HOME: home }, stdout: "pipe", stderr: "pipe" });
        const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
        return { out, err, exit };
      };
      expect((await mue("connect", "--server", url)).err).toContain("T3 Code is not running");
      mkdirSync(`${root}/.t3/userdata`, { recursive: true });
      writeFileSync(`${root}/.t3/userdata/server-runtime.json`, JSON.stringify({ port: t3.port }));

      // A sign-in to T3 Code from long ago, which T3 Code no longer takes: replaced, not tried.
      mkdirSync(home, { recursive: true });
      writeFileSync(`${home}/t3-token`, "run-out");
      const longAgo = Date.now() / 1000 - 91 * 86_400;
      utimesSync(`${home}/t3-token`, longAgo, longAgo);
      const check = await mue("connect", "--server", url, "--check");
      expect(readFileSync(`${home}/t3-token`, "utf8")).toBe("t3-session");
      expect(check.err).toBe("");
      expect(check.out).toContain("codex:gpt-6:high");
      expect(check.out).toContain("  notes");
      expect(await env.sql`select 1 from agent_connects`).toHaveLength(0);
      expect((await mue("connect", "--wait")).err).toContain("nothing is waiting for approval");

      const asked = await mue("connect", "--server", url, "--run", "codex:gpt-6:high", "--workspace", "notes");
      expect({ exit: asked.exit, err: asked.err }).toEqual({ exit: 0, err: "" });
      const kept = JSON.parse(readFileSync(`${home}/connect.json`, "utf8")) as { secret: string; check: string };
      expect(statSync(`${home}/connect.json`).mode & 0o777).toBe(0o600);
      expect(asked.out).toContain(`check code: ${kept.check}`);
      expect(asked.out).not.toContain(kept.secret);
      expect(asked.out).toContain("only for the person whose agent this machine is to run");

      const waiting = mue("connect", "--wait", "--no-service");
      await answerConnect(env.ctx, bea, { code: /code=(\S+)/.exec(asked.out)![1]!, approve: true, run: "codex:gpt-6:high", workspace: "notes" });
      const done = await waiting;
      expect({ exit: done.exit, err: done.err }).toEqual({ exit: 0, err: "" });
      expect(done.out).toContain("this machine runs @bea-agent");
      const token = readFileSync(`${home}/token`, "utf8");
      expect(done.out).not.toContain(token);
      expect(statSync(`${home}/token`).mode & 0o777).toBe(0o600);
      expect((await authenticate(env.ctx, token)).actor.memberId).toBe(id("bea-agent"));
      expect(parse(readFileSync(`${home}/host.yaml`, "utf8"))).toMatchObject({ server: url, runtime_mode: "full-access" });
      expect(existsSync(`${home}/connect.json`)).toBe(false);
      // Never over an agent that is there, unasked.
      expect((await mue("connect", "--server", url)).err).toContain("already runs a Mue agent");
    } finally {
      server.stop(true);
      t3.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("--wait run again after a late approval still connects: the server says when a request is over, not this machine", async () => {
    const home = mkdtempSync(`${tmpdir()}/mue-wait-`);
    const server = Bun.serve({ port: 0, fetch: (req, srv) => app.fetch(req, srv) });
    const enrolled: string[] = [], said: string[] = [];
    const d: ConnectDeps = {
      home, advert: async () => ({ runs: RUNS, workspaces: BODY.workspaces, runtime_mode: "full-access", offered: { runs: [], workspaces: [] } }),
      keep: (name, value) => writeFileSync(`${home}/${name}`, value), enrolled: async (_s, t) => void enrolled.push(t), service: () => "", say: (l) => void said.push(l), pollMs: 1,
    };
    const asked = async () => {
      await connect(d, { server: server.url.origin });
      return /code=(\S+)/.exec(said.at(-1)!)![1]!;
    };
    try {
      await answerConnect(env.ctx, bea, { code: await asked(), ...YES });
      // Approved in the last of its 15 minutes, collected after them.
      setSystemTime(Date.now() + 16 * 60_000);
      await connect(d, { wait: true, service: false });
      expect(enrolled).toHaveLength(1);
      expect(existsSync(`${home}/connect.json`)).toBe(false);
      setSystemTime();

      await asked();
      await env.sql`update agent_connects set expires_at = now() - interval '1 second' where collected_at is null`;
      expect(await code(connect(d, { wait: true }))).toBe("connect_gone");
      expect(existsSync(`${home}/connect.json`)).toBe(false);
    } finally {
      setSystemTime();
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("--wait asks again while the server is away, and stops when it is turned down", async () => {
    const home = mkdtempSync(`${tmpdir()}/mue-wait-`);
    let n = 0;
    const server = Bun.serve({ port: 0, fetch: () => (++n < 3 ? new Response("{}", { status: 503 }) : n === 3 ? Response.json({ state: "waiting" }) : Response.json({ code: "connect_refused", title: "turned down" }, { status: 403 })) });
    try {
      writeFileSync(`${home}/connect.json`, JSON.stringify({ server: server.url.origin, url: "u", check: "c", secret: "s" }));
      const d: ConnectDeps = { home, advert: () => { throw new Error("not asked"); }, keep: () => {}, enrolled: () => { throw new Error("not enrolled"); }, service: () => "", say: () => {}, pollMs: 1 };
      expect(await code(connect(d, { wait: true }))).toBe("connect_refused");
      expect(n).toBe(4);
      expect(existsSync(`${home}/connect.json`)).toBe(false);
    } finally {
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("connected stays connected when the service cannot start: said, with the way to run it by hand", async () => {
    const home = mkdtempSync(`${tmpdir()}/mue-wait-`);
    const server = Bun.serve({ port: 0, fetch: () => Response.json({ state: "connected", token: "tok", handle: "bea-agent" }) });
    try {
      writeFileSync(`${home}/connect.json`, JSON.stringify({ server: server.url.origin, url: "u", check: "c", secret: "s" }));
      const said: string[] = [];
      let kept = "";
      await connect({ home, advert: () => { throw new Error("not asked"); }, keep: () => {}, enrolled: async (_s, t) => { kept = t; }, service: () => { throw new Error("no systemd: keep `mue host run` running yourself"); }, say: (l) => void said.push(l) }, { wait: true });
      expect(kept).toBe("tok");
      expect(said.at(-1)).toContain("mue host run");
      expect(said.join("\n")).not.toContain("tok");
    } finally {
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a T3 Code sign-in is renewed once it is 60 days old, before its 90 run out", async () => {
    const file = `${mkdtempSync(`${tmpdir()}/mue-t3tok-`)}/t3-token`;
    writeFileSync(file, "old");
    const days = (n: number) => { const at = Date.now() / 1000 - n * 86_400; utimesSync(file, at, at); };
    days(59);
    expect(await renewedT3Token(file, async () => "new")).toBeNull();
    days(61);
    expect(await renewedT3Token(file, async () => "new")).toBe("new");
    expect(await renewedT3Token(`${file}-none`, async () => "new")).toBe("new");
  });

  test("a running wrapper takes the file's sign-in whenever it is another than its own, however old, and renews an old one", async () => {
    const file = `${mkdtempSync(`${tmpdir()}/mue-t3keep-`)}/t3-token`;
    const seen: string[] = [];
    const t3Code = Bun.serve({ port: 0, fetch: (r) => { seen.push(r.headers.get("authorization")!); return Response.json({}); } });
    try {
      const put = (token: string, days: number) => { writeFileSync(file, `${token}\n`); const at = Date.now() / 1000 - days * 86_400; utimesSync(file, at, at); };
      let issued = 0;
      const issue = async () => { const token = `issued-${++issued}`; put(token, 0); return token; };
      const t3 = new T3(`http://127.0.0.1:${t3Code.port}`, "first");
      const uses = async () => { await t3.http("/x"); return seen.at(-1)!.replace("Bearer ", ""); };
      const look = async (by = issue) => { await keepT3SignIn(file, t3, by); return uses(); };
      put("first", 59);
      expect([await look(), issued]).toEqual(["first", 0]);
      // Past day 60, `connect --check` renewed it first: the file is fresh, the wrapper's own is not.
      put("theirs", 0);
      expect([await look(), issued]).toEqual(["theirs", 0]);
      // Another one that is old by now is still taken when no new one can be had.
      put("older", 61);
      await expect(look(async () => { throw new Error("T3 Code is not running"); })).rejects.toThrow("not running");
      expect(await uses()).toBe("older");
      expect([await look(), issued]).toEqual(["issued-1", 1]);
      rmSync(file);
      expect([await look(), issued]).toEqual(["issued-2", 2]);
      // Caught while another process writes it: the one it holds stays.
      writeFileSync(file, "");
      expect([await look(), issued]).toEqual(["issued-2", 2]);
    } finally {
      t3Code.stop(true);
    }
  });
});

describe("mue host service", () => {
  const spec = (platform: NodeJS.Platform, userHome: string): ServiceSpec => ({ home: `${userHome}/.mue/host`, command: [`${userHome}/my bin/mue$1%n`], platform, userHome, uid: 501 });
  test("Linux gets a systemd user unit and macOS a launchd agent, each with odd paths taken as text; no sudo", () => {
    const l = serviceFile(spec("linux", "/home/b"));
    expect([l.name, l.path]).toEqual(["mue-host", "/home/b/.config/systemd/user/mue-host.service"]);
    expect(l.text).toContain('ExecStart="/home/b/my bin/mue$$1%%n" host run');
    expect(l.text).toContain('Environment="MUE_HOST_HOME=/home/b/.mue/host"');
    expect(serviceFile({ ...spec("linux", "/home/b"), home: "/home/b/.mue/host-own/" }).name).toBe("mue-host-own");
    const m = serviceFile({ ...spec("darwin", "/Users/b"), command: ["/Users/b/a&b/mue"] });
    expect(m.path).toBe("/Users/b/Library/LaunchAgents/com.usemue.mue-host.plist");
    expect(m.text).toContain("<string>/Users/b/a&amp;b/mue</string><string>host</string><string>run</string>");
    expect(() => serviceFile(spec("win32", "C:/b"))).toThrow("no service on win32");
  });

  test("install starts it afresh, status and remove follow; a machine without services is told what to do", () => {
    for (const platform of ["linux", "darwin"] as const) {
      const s = spec(platform, mkdtempSync(`${tmpdir()}/mue-service-`));
      const ran: string[] = [];
      const run: Exec = (cmd) => { ran.push(cmd.join(" ")); return { ok: true, out: "state = running" }; };
      expect(serviceStatus(s, run)).toContain("not installed");
      expect(installService(s, run)).toContain("runs in the background");
      expect(existsSync(serviceFile(s).path)).toBe(true);
      expect(serviceStatus(s, run)).toContain(": running");
      expect(removeService(s, run)).toContain("stopped and removed");
      expect(existsSync(serviceFile(s).path)).toBe(false);
      expect(ran.join("\n")).not.toContain("sudo");
      expect(ran).toContain(platform === "linux" ? "systemctl --user restart mue-host" : `launchctl bootstrap gui/501 ${serviceFile(s).path}`);
      rmSync(s.userHome, { recursive: true, force: true });
    }
    const s = spec("linux", mkdtempSync(`${tmpdir()}/mue-service-`));
    expect(() => installService(s, () => ({ ok: false, out: "System has not been booted with systemd" }))).toThrow("keep `mue host run` running yourself");
    rmSync(s.userHome, { recursive: true, force: true });
  });

  test("a service of that name somebody wrote by hand is neither replaced nor deleted", () => {
    const s = spec("linux", mkdtempSync(`${tmpdir()}/mue-service-`));
    const { path } = serviceFile(s), theirs = "[Service]\nExecStart=bun src/cli/main.ts host run\n";
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, theirs);
    const ran: string[] = [];
    const run: Exec = (cmd) => { ran.push(cmd.join(" ")); return { ok: true, out: "" }; };
    expect(() => installService(s, run)).toThrow("was not made by `mue host service`");
    expect(() => removeService(s, run)).toThrow("was not made by `mue host service`");
    expect(readFileSync(path, "utf8")).toBe(theirs);
    expect(ran).toEqual([]);
    rmSync(s.userHome, { recursive: true, force: true });
  });
});

describe("mue host service, for one home only", () => {
  const dir = () => mkdtempSync(`${tmpdir()}/mue-service-`);
  const spec = (platform: NodeJS.Platform, userHome: string, home = ".mue/host"): ServiceSpec => ({ home: `${userHome}/${home}`, command: ["/b/mue"], platform, userHome, uid: 501 });

  test("another home whose folder has the same name: its service is not taken over, reported as this one's or removed", () => {
    for (const platform of ["linux", "darwin"] as const) {
      const userHome = dir(), first = spec(platform, userHome), second = spec(platform, userHome, "work/host");
      const ran: string[] = [];
      const run: Exec = (cmd) => { ran.push(cmd.join(" ")); return { ok: true, out: "state = running" }; };
      installService(first, run);
      const { path } = serviceFile(first), text = readFileSync(path, "utf8");
      expect(serviceFile(second).path).toBe(path);
      ran.length = 0;
      expect(serviceStatus(second, run)).toContain(`not installed for ${userHome}/work/host`);
      expect(() => installService(second, run)).toThrow("another MUE_HOST_HOME");
      expect(() => removeService(second, run)).toThrow("another MUE_HOST_HOME");
      expect(ran).toEqual([]);
      expect(readFileSync(path, "utf8")).toBe(text);
      // The same home, spelled another way, is the same one.
      expect(serviceStatus({ ...first, home: `${first.home}/` }, run)).toContain(": running");
      rmSync(userHome, { recursive: true, force: true });
    }
  });

  test("a service that cannot be stopped is said and kept; one that is not loaded is removed", () => {
    for (const [platform, failed, notLoaded] of [
      ["linux", "Failed to connect to bus: No medium found", "Failed to stop mue-host.service: Unit mue-host.service not loaded."],
      ["darwin", "Boot-out failed: 5: Input/output error", "Boot-out failed: 3: No such process"],
    ] as const) {
      const s = spec(platform, dir()), { path } = serviceFile(s);
      installService(s, () => ({ ok: true, out: "" }));
      expect(() => removeService(s, () => ({ ok: false, out: failed }))).toThrow(failed);
      expect(existsSync(path)).toBe(true);
      expect(removeService(s, () => ({ ok: false, out: notLoaded }))).toContain("stopped and removed");
      expect(existsSync(path)).toBe(false);
      rmSync(s.userHome, { recursive: true, force: true });
    }
  });
});

test("signing in goes on to the approval link, its code included, and never to another site", () => {
  const at = (url: string) => afterSignIn(new URL(url));
  expect(at("https://mue.test/agent/connect?code=abc_-1")).toBe("/agent/connect?code=abc_-1");
  expect(at("https://mue.test/previews/pv_1?x=1")).toBe("/previews/pv_1");
  for (const path of ["/", "/agent", "//evil.test/agent/connect?code=x", "/agent/connect/../..//evil.test", "/login?next=https://evil.test"]) expect(at(`https://mue.test${path}`)).toBe("/");
});

describe("going back to a server from before", () => {
  test("drop-own-agent-setup takes the two new keys out of every stored revision, and leaves own agents on", async () => {
    await merge({ "ops/installation.yaml": INSTALL(`${ON}  policy: local_first # for now\n  setup_guidance: Ask Ada.\n`) });
    expect((await dropOwnAgentSetup(env.ctx)).revisions).toBeGreaterThan(0);
    expect(await env.sql`select 1 from config_revisions where files::text ~ 'setup_guidance|local_first'`).toHaveLength(0);
    env.ctx.snapshots.clear();
    const snap = await snapshotFor(env.ctx, (await active(env.ctx)).rev);
    expect(snap.installation.own_agents).toEqual({ kinds: ["assistant"] });
    expect(snap.members.get(id("bea-agent"))?.own_agent_of).toBe("bea");
  });
});
