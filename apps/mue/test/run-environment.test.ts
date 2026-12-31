// `process.run.environment` on a wrapper's step (ADR 0029): which wrappers are offered it, what a claim records and its
// agent is told, what `mue why` and the pages say, leads, overrides and reroutes, and the way back.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import type { Actor } from "../src/domain/access.ts";
import { compile, ConfigError, contentHash, type Files } from "../src/domain/config.ts";
import { advertisedEnvironments } from "../src/domain/environment-advert.ts";
import { environmentState } from "../src/domain/environments.ts";
import { configOf, reroutedRun } from "../src/domain/reroute.ts";
import { droppedStepEnvironments } from "../src/domain/run-adapters.ts";
import { effectiveRun, readRun, stepEnvironment } from "../src/domain/runs.ts";
import { environmentsHere } from "../src/host/main.ts";
import { authenticate, createSession, issueTicket } from "../src/server/auth.ts";
import { active, createDraft, dropStepEnvironments, mergeDraft, snapshotFor } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import { why } from "../src/server/ops.ts";
import { overrideRun } from "../src/server/override.ts";
import { setSecret } from "../src/server/secrets.ts";
import { liftReroute, listReroutes, rerouteOptions, setReroute } from "../src/server/reroute.ts";
import * as views from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { editChannel } from "../src/web/channel-yaml.ts";

const OPUS = "claudeAgent:claude-opus-5-5:high", SOL = "codex:gpt-6.1-sol:high";
const OLD = "0".repeat(64);
const MEDIA = { "environments/media/environment.yaml": "description: Whisper and ffmpeg\n", "environments/media/build.sh": "apt-get install -y ffmpeg\n" };
/** An environment with a `prepare.sh`, which runs only in a step's own worktree. */
const WEB = { "environments/web/environment.yaml": "description: Node\n", "environments/web/build.sh": "apt-get install -y nodejs\n", "environments/web/prepare.sh": "npm ci\n" };
const ASK = "    ask:\n      kind: wait\n      description: ask\n      ask: { pattern: question, to: owner }\n";
const channel = (name: string, more = "", work = "[member:has, member:lacks]") =>
  `schema: 1\nid: ch_en${name}\ntitle: ${name}\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high${more} }\n  exits:\n    done: { kind: settle, description: done }\n${ASK}access:\n  grants:\n    read: [all]\n    post: [all]\n    reply: [all]\n    work: ${work}\n`;
const member = (h: string) => `id: mb_en${h}\nname: ${h}\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n`;
const ADVERT = {
  workspaces: ["monorepo"], capacity: 50, scripts: false, runtime_mode: "full-access",
  runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }, { provider: "codex", model: "gpt-6.1-sol", efforts: ["high"] }],
};
const CLOUD = { adapter: "factory" as const, provider: "default", model: "gemini-4-neon", effort: "medium" };

let env: TestEnv;
let ada: Actor;
/** The hash of `media` as configured. */
let hash: string;
const id = (h: string) => env.snap.byHandle.get(h)!;
const advertise = (h: string, environments?: unknown, host = id(h)) => env.sql`insert into hosts (id, member_id, ephemeral, name, adverts, last_seen_at)
  values (${host}, ${id(h)}, ${host !== id(h)}, ${host}, ${env.sql.json({ ...ADVERT, ...(environments ? { environments } : {}) } as never)}, now())
  on conflict (id) do update set adverts = excluded.adverts, last_seen_at = now(), draining_at = null`;
async function apply(files: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada, files, "environment test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = configOf(await active(env.ctx));
}
const post = async (ch: string) => (await w.postRoot(env.ctx, ada, ch, { title: `Work in ${ch}`, body: "Do it." })).id;
const offerTo = (h: string, th: string | null = null) => w.offer(env.ctx, id(h), th);
const said = (p: Promise<unknown>) => p.then(() => null, (e) => [e.code, e.message]);
const recorded = async (th: string) => ({ ...(await env.sql`select environment, environment_hash, environment_running from claims where thread_id = ${th} order by created_at desc, id desc limit 1`)[0] });
const line = (prompt: string) => prompt.split("\n").find((l) => l.startsWith("Environment:"));

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  await apply({
    "people/members/has.yaml": member("has"), "people/members/lacks.yaml": member("lacks"), ...MEDIA,
    "channels/envs/channel.yaml": "schema: 1\nid: ch_enenvs\ntitle: Envs\n",
    "channels/envs/video/channel.yaml": channel("video", ", environment: media"),
    "channels/envs/plain/channel.yaml": channel("plain"),
    "channels/envs/leads/channel.yaml": channel("leads", ", environment: media", "[]"),
  });
  hash = env.snap.environments.get("media")!.hash;
});
afterAll(() => env.close());
beforeEach(async () => {
  await env.sql`update claims set status = 'ended', ended_at = now(), end_reason = 'exited' where status <> 'ended'`;
  await env.sql`update threads set state = 'cancelled', claim_id = null where state in ('ready', 'claimed', 'waiting', 'blocked')`;
  for (const r of await listReroutes(env.ctx, ada)) await liftReroute(env.ctx, ada, r.channel.path);
  await advertise("has", [{ name: "media" }]);
  await advertise("lacks");
});

describe("in configuration", () => {
  const problems = (files: Record<string, string | null>, o: Parameters<typeof compile>[2] = { fresh: true, prior: env.snap }) => {
    const next: Files = { ...env.snap.files };
    for (const [p, t] of Object.entries(files)) if (t === null) delete next[p]; else next[p] = t;
    try { compile("cf_test", next, o); return ""; } catch (e) { if (e instanceof ConfigError) return e.message; throw e; }
  };
  const none = Object.fromEntries(Object.keys(MEDIA).map((p) => [p, null]));
  test("a wrapper's step names an environment that is defined, and says so when it is not", () => {
    expect(env.snap.channels.get("ch_envideo")!.run).toMatchObject({ environment: "media", environment_fixed: true });
    expect(problems({ "channels/envs/plain/channel.yaml": channel("plain", ", environment: vdieo") })).toContain("process.run.environment 'vdieo' is not defined: it needs environments/vdieo/");
    // One that is still named does not go.
    expect(problems(none)).toContain("process.run.environment 'media' is not defined");
  });
  test("a stored revision compiles without the definition, and what it left undefined holds up no other change", () => {
    expect(problems(none, {})).toBe("");
    const files = Object.fromEntries(Object.entries(env.snap.files).filter(([p]) => !(p in MEDIA)));
    const prior = compile("cf_old", files);
    expect(() => compile("cf_new", { ...files, "channels/envs/plain/channel.yaml": channel("plain").replace("title: plain", "title: Plain") }, { fresh: true, prior })).not.toThrow();
    expect(() => compile("cf_new", { ...files, "channels/envs/plain/channel.yaml": channel("plain", ", environment: media") }, { fresh: true, prior })).toThrow("'media' is not defined");
  });
  test("the flow page's edit of a run keeps its environment", () => {
    const edited = editChannel(channel("video", ", environment: media"), { run: { ...parse(channel("video", ", environment: media")).process.run, effort: "low" } });
    expect(parse(edited).process.run).toMatchObject({ effort: "low", environment: "media" });
  });
  test("no layer above the channel changes it, on whichever adapter; a cloud runner's own name stays there", () => {
    const step = readRun(parse(channel("video", ", environment: media")).process.run).run;
    const over = (run: typeof step, to: object) => effectiveRun(run, [{ name: "thread", run: to as never }]);
    expect(stepEnvironment(over(step, { ...CLOUD }))).toBe("media");
    const cloud = readRun({ ...CLOUD, provider: undefined as never, workspace: "main", environment: "droid" } as never).run;
    expect([stepEnvironment(cloud), over(cloud, CLOUD).environment, over(cloud, { ...CLOUD, adapter: "t3code" }).environment]).toEqual([undefined, "droid", undefined]);
    const spec = parse(channel("video", ", environment: media")).process.run;
    const { provider: _, ...factory } = CLOUD;
    expect(reroutedRun(spec, { run: factory }).environment).toBe("media");
    expect(reroutedRun({ ...factory, workspace: "main", environment: "droid" }, { run: { adapter: "t3code", provider: "claudeAgent", model: "m" } }).environment).toBeUndefined();
  });
});

describe("what a wrapper says it has", () => {
  test("names, each once, with the hash of an image; the rest is left out", () => {
    expect(advertisedEnvironments([{ name: "media" }, { name: "web", hash: OLD }, { name: "web" }, { name: "Not One" }, null, "media", { name: "x", hash: "abc" }]))
      .toEqual([{ name: "media" }, { name: "web", hash: OLD }, { name: "x" }]);
    expect(advertisedEnvironments("media")).toEqual([]);
  });
  test("host.yaml's names, and the file an image carries", () => {
    const dir = mkdtempSync(join(tmpdir(), "mue-env-")), file = join(dir, "environment.json");
    try {
      expect(environmentsHere({}, file)).toEqual([]);
      expect(environmentsHere({ environments: ["media", "Bad Name"] }, file)).toEqual([{ name: "media" }]);
      writeFileSync(file, JSON.stringify({ name: "media", hash: OLD }));
      expect(environmentsHere({ environments: ["media", "web"] }, file)).toEqual([{ name: "media", hash: OLD }, { name: "web" }]);
      for (const bad of ["{", "null", JSON.stringify({ name: "media" })]) {
        writeFileSync(file, bad);
        expect(environmentsHere({}, file)).toEqual([]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("host.hello keeps them, and a wrapper from before them has none", async () => {
    const app = buildApp(env.ctx);
    const call = async (path: string, body: unknown, auth = "") => (await app.fetch(new Request(`http://test${path}`, { method: "POST", headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" }, body: JSON.stringify(body) }))).json() as Promise<Record<string, any>>;
    const { token } = await call("/v1/host/enrol", { ticket: await issueTicket(env.ctx, "host", id("has"), null) });
    const advert = async () => (await env.sql<{ adverts: any }[]>`select adverts from hosts where id = ${id("has")}`)[0]!.adverts.environments;
    await call("/v1/host/hello", { version: "test", ...ADVERT, environments: [{ name: "media", hash: OLD, note: "x" }, 3] }, token);
    expect(await advert()).toEqual([{ name: "media", hash: OLD }]);
    await call("/v1/host/hello", { version: "test", ...ADVERT }, token);
    expect(await advert()).toBeUndefined();
  });
});

describe("offers", () => {
  test("a step that names one goes only to a wrapper that has it, and is in nobody's way", async () => {
    const video = await post("envs/video"), plain = await post("envs/plain");
    expect((await offerTo("lacks"))?.thread.id).toBe(plain);
    expect(await offerTo("lacks")).toBeNull();
    const o = (await offerTo("has"))!;
    expect([o.thread.id, o.run]).toEqual([video, expect.objectContaining({ environment: "media" })]);
  });
  test("a step that names none goes to either, as before", async () => {
    for (const h of ["has", "lacks"]) {
      const th = await post("envs/plain"), o = (await offerTo(h, th))!;
      expect([o.thread.id, line(o.prompt), "environment" in o.run]).toEqual([th, undefined, false]);
      expect(await recorded(th)).toEqual({ environment: null, environment_hash: null, environment_running: null });
    }
  });
  test("a thread held for a wrapper that no longer has it goes to another", async () => {
    const th = await post("envs/video");
    const { actor } = await authenticate(env.ctx, (await offerTo("has", th))!.claim_token!);
    await w.claim(env.ctx, actor, th);
    await w.exitThread(env.ctx, actor, th, { exit: "ask", ask: { body: "Which?", options: [] } });
    const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th} and answered_at is null`;
    await w.answerAsk(env.ctx, ada, q!.id, "This.");
    await advertise("lacks", [{ name: "media" }]);
    expect(await offerTo("lacks", th)).toBeNull();
    await advertise("has");
    expect((await offerTo("lacks", th))?.thread.id).toBe(th);
  });
});

describe("a claim", () => {
  const show = `\`mue config-show environments/media/environment.yaml --rev `;
  test("in host mode: records the name and the pinned hash, and its agent is told nothing was built", async () => {
    const th = await post("envs/video"), prompt = (await offerTo("has", th))!.prompt;
    expect(await recorded(th)).toEqual({ environment: "media", environment_hash: hash, environment_running: null });
    expect(line(prompt)).toStartWith(`Environment: \`media\`, declared by the machine (nothing was built from definition ${hash.slice(0, 12)}). What it installs: ${show}${env.snap.rev}\``);
    expect(line(prompt)).toContain("environments/media/build.sh");
    expect(line(prompt)).not.toContain("boot.sh");
  });
  test("on an image: the same definition, or another, which is said and refuses nothing; a continued conversation is told too", async () => {
    await advertise("has", [{ name: "media", hash }]);
    const th = await post("envs/video"), o = (await offerTo("has", th))!;
    expect(line(o.prompt)).toContain(`built from the pinned definition ${hash.slice(0, 12)}.`);
    const { actor } = await authenticate(env.ctx, o.claim_token!);
    await w.claim(env.ctx, actor, th);
    await w.exitThread(env.ctx, actor, th, { exit: "ask", ask: { body: "Which?", options: [] } });
    const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th} and answered_at is null`;
    await w.answerAsk(env.ctx, ada, q!.id, "This.");
    await advertise("has", [{ name: "media", hash: OLD }]);
    const next = (await offerTo("has", th))!, text = `built from definition ${OLD.slice(0, 12)}, not the pinned ${hash.slice(0, 12)}`;
    for (const p of [next.prompt, next.continuation!.prompt]) expect(line(p)).toContain(text);
    expect(await recorded(th)).toEqual({ environment: "media", environment_hash: hash, environment_running: OLD });
    expect((await why(env.ctx, ada, th)).environment).toEqual({ name: "media", hash, on: [{ agent: "has", running: OLD, state: text }] });
    const d = await views.threadDetail(env.ctx, ada, th);
    expect([d.claim!.environment, d.claims[1]!.environment]).toEqual([{ name: "media", hash, running: OLD, state: text }, { name: "media", hash, running: hash, state: `built from the pinned definition ${hash.slice(0, 12)}` }]);
  });
  test("with no definition where the thread is pinned", () => {
    expect(environmentState({ hash: null, running: null })).toBe("declared by the machine, and not defined in the pinned configuration");
    expect(environmentState({ hash: null, running: OLD })).toBe(`built from definition ${OLD.slice(0, 12)}, and not defined in the pinned configuration`);
  });
});

describe("mue why and the pages", () => {
  test("names who has it, who does not, and when nobody does", async () => {
    const th = await post("envs/video");
    const one = await why(env.ctx, ada, th);
    expect([one.candidates, one.reasons, one.environment]).toEqual([["@has"], ["@lacks: does not advertise environment media"], { name: "media", hash, on: [{ agent: "has", running: null, state: expect.stringContaining("declared by the machine") }] }]);
    await advertise("has");
    const none = await why(env.ctx, ada, th);
    expect([none.candidates, none.environment!.on, none.reasons[0]]).toEqual([[], [], expect.stringContaining("no wrapper advertises environment `media`")]);
    expect((await why(env.ctx, ada, await post("envs/plain"))).environment).toBeNull();
  });
  test("of an agent's two wrappers, the one that has it speaks for the agent, as the offer goes to it", async () => {
    const th = await post("envs/video");
    await advertise("has", [{ name: "media" }], "hs_en2");
    try {
      await advertise("has"); // heard from last, without it
      expect((await why(env.ctx, ada, th)).candidates).toEqual(["@has"]);
      await w.runThread(env.ctx, ada, th, { for: "has", mode: "next" });
      expect((await why(env.ctx, ada, th)).run?.blockers).toEqual([]);
      expect(await offerTo("has", th)).toBeNull();
      expect((await w.offer(env.ctx, { memberId: id("has"), hostId: "hs_en2" }, th))?.thread.id).toBe(th);
    } finally {
      await env.sql`update hosts set pruned_at = now() where id = 'hs_en2'`;
    }
  });
  test("a step that names none is judged by the wrapper heard from last, whatever another one has", async () => {
    const th = await post("envs/plain");
    // Not heard from for 2 days: it has an environment, and not the workspace.
    await advertise("has", [{ name: "media" }], "hs_en3");
    await env.sql`update hosts set last_seen_at = now() - interval '2 days', adverts = adverts || '{"workspaces": []}' where id = 'hs_en3'`;
    try {
      await advertise("has");
      const one = await why(env.ctx, ada, th);
      expect([one.candidates, one.reasons]).toEqual([["@has", "@lacks"], []]);
      await w.runThread(env.ctx, ada, th, { for: "has", mode: "next" });
      expect((await why(env.ctx, ada, th)).run?.blockers).toEqual([]);
      expect((await offerTo("has", th))?.thread.id).toBe(th);
    } finally {
      await env.sql`update hosts set pruned_at = now() where id = 'hs_en3'`;
    }
  });
  test("a pin whose environment the channel has since changed or dropped says to re-pin, staged or not", async () => {
    const web = Object.fromEntries(Object.entries(MEDIA).map(([p, t]) => [p.replace("/media/", "/web/"), t]));
    await apply({ ...web, "channels/envs/moved/channel.yaml": channel("moved", ", environment: media") });
    await advertise("has");
    const th = await post("envs/moved"), staged = await post("envs/moved");
    await w.runThread(env.ctx, ada, staged, { for: "has", mode: "next" });
    expect((await why(env.ctx, ada, th)).repin).toBeNull();
    for (const [more, now] of [[", environment: web", "environment web"], ["", "no environment"]] as const) {
      await apply({ "channels/envs/moved/channel.yaml": channel("moved", more) });
      const note = new RegExp(`^pinned to r\\d+'s run ${OPUS} in workspace monorepo with environment media; the active r\\d+ runs ${OPUS} in monorepo with ${now}: mue repin `);
      const one = await why(env.ctx, ada, th), other = await why(env.ctx, ada, staged);
      expect([one.repin, one.reasons[0]]).toEqual([expect.objectContaining({ to: expect.objectContaining({ run_key: OPUS }) }), expect.stringMatching(note)]);
      expect([other.repin, other.run!.blockers[0]]).toEqual([expect.anything(), expect.stringMatching(note)]);
    }
    await w.threadVerb(env.ctx, ada, th, "repin");
    const after = await why(env.ctx, ada, th);
    expect([after.repin, after.candidates]).toEqual([null, ["@has", "@lacks"]]);
    // A change that leaves the environment as it is gives no hint.
    await apply({ "channels/envs/moved/channel.yaml": channel("moved").replace("title: moved", "title: Moved") });
    expect((await why(env.ctx, ada, th)).repin).toBeNull();
  });
  test("a staged run waits for its agent to have it", async () => {
    const th = await post("envs/video");
    await w.runThread(env.ctx, ada, th, { for: "lacks", mode: "now" });
    expect(await offerTo("lacks", th)).toBeNull();
    expect((await why(env.ctx, ada, th)).run).toEqual(expect.objectContaining({ for: "lacks", blockers: ["@lacks does not advertise environment media"] }));
    expect((await why(env.ctx, ada, th)).run).not.toHaveProperty("adverts");
  });
  test("the channel and its agents show it", async () => {
    const list = await views.listChannels(env.ctx, ada);
    expect(["envs/video", "envs/plain"].map((p) => list.find((c) => c.path === p)!.environment)).toEqual(["media", null]);
    const ms = (await views.members(env.ctx, ada)).members;
    expect(["has", "lacks"].map((h) => ms.find((m) => m.handle === h)!.wrappers!.map((x) => x.environments))).toEqual([[[{ name: "media" }]], [[]]]);
  });
});

test("the CLI says the same: channels, members, why, thread", async () => {
  const server = Bun.serve({ port: 0, fetch: buildApp(env.ctx).fetch }), dir = mkdtempSync(join(tmpdir(), "mue-env-"));
  const token = await createSession(env.ctx, ada.memberId, "cli");
  const mue = async (...args: string[]) => {
    const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], { env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: token }, stdout: "pipe", stderr: "ignore" });
    return new Response(p.stdout).text();
  };
  try {
    await advertise("has", [{ name: "media", hash: OLD }]);
    expect(await mue("channels")).toMatch(/envs\/video .* environment media/);
    expect(await mue("members")).toMatch(/@has .* environments: media \(built from 000000000000\)/);
    const th = await post("envs/video"), state = `built from definition ${OLD.slice(0, 12)}, not the pinned ${hash.slice(0, 12)}`;
    const said = await mue("why", th);
    for (const x of [`environment media: pinned definition ${hash.slice(0, 12)}`, `  @has: ${state}`, "✓ @has", "✗ @lacks: does not advertise environment media"]) expect(said).toContain(x);
    await offerTo("has", th);
    expect(await mue("thread", th)).toContain(`environment media: ${state}`);
  } finally {
    void server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

describe("prepare.sh", () => {
  const PREPARED = ", environment: web, worktree: true", BARE = ", environment: web";
  const LACKS = "cannot run the prepare.sh of environment web: this run has no worktree of its own (process.run.worktree)";
  const OLDER = "does not run prepare.sh, which environment web has: upgrade it (mue upgrade)";
  const step = (more: string, title = "prep") => ({ "channels/envs/prep/channel.yaml": channel("prep", more).replace("title: prep", `title: ${title}`) });
  const runs = (h: string, prepares = true) => env.sql`update hosts set adverts = adverts || ${env.sql.json({ environments: [{ name: "web" }], ...(prepares ? { prepares } : {}) })} where id = ${id(h)}`;
  const mistake = (files: Files, prior = env.snap) => {
    try { compile("cf_x", { ...prior.files, ...files }, { fresh: true, prior }); return ""; } catch (e) { return (e as Error).message; }
  };
  beforeAll(() => apply({ ...WEB, ...step(PREPARED) }));
  beforeEach(async () => void (await runs("has")));

  test("new configuration needs a worktree for it, from either side; a stored revision compiles, and holds up no other change", () => {
    const says = "environment 'web' has a prepare.sh, which runs only in a worktree of the step's own: set process.run.worktree: true";
    expect(mistake(step(BARE))).toContain(says);
    expect(mistake({ "environments/media/prepare.sh": "true\n" })).toContain("environment 'media' has a prepare.sh");
    const old = compile("cf_old", { ...env.snap.files, ...step(BARE) });
    expect(old.channels.get("ch_enprep")!.run).toMatchObject({ prepares: true, worktree: false });
    expect(mistake(step(BARE, "Other"), old)).toBe("");
    expect(mistake({ "channels/envs/plain/channel.yaml": channel("plain", BARE) }, old)).toContain(says);
  });
  test("the offer carries the pinned script; a wrapper that does not run it, from before, gets none", async () => {
    const th = await post("envs/prep");
    await runs("lacks", false);
    expect(await offerTo("lacks", th)).toBeNull();
    expect((await why(env.ctx, ada, th)).reasons).toEqual([`@lacks: ${OLDER}`]);
    // Another script since: the thread keeps the one it is pinned to.
    await apply({ "environments/web/prepare.sh": "npm install\n" });
    const o = (await offerTo("has", th))!;
    expect([o.prepare, o.run]).toEqual(["npm ci\n", expect.objectContaining({ environment: "web", worktree: true })]);
    await apply(WEB);
    expect(await offerTo("lacks", await post("envs/plain"))).not.toHaveProperty("prepare");
  });
  test("a wrapper says it runs them in its hello", async () => {
    const app = buildApp(env.ctx);
    const call = async (path: string, body: unknown, auth = "") => (await app.fetch(new Request(`http://test${path}`, { method: "POST", headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" }, body: JSON.stringify(body) }))).json() as Promise<Record<string, any>>;
    const { token } = await call("/v1/host/enrol", { ticket: await issueTicket(env.ctx, "host", id("has"), null) });
    for (const [sent, kept] of [[true, true], ["yes", undefined], [undefined, undefined]]) {
      await call("/v1/host/hello", { version: "test", ...ADVERT, environments: [{ name: "web" }], prepares: sent }, token);
      expect((await env.sql<{ adverts: any }[]>`select adverts from hosts where id = ${id("has")}`)[0]!.adverts.prepares).toBe(kept);
    }
  });
  test("a thread pinned to a revision without the worktree is offered to nobody, and why says to re-pin", async () => {
    await apply(step(""));
    const th = await post("envs/prep");
    // As a server from before this took it.
    const files = { ...env.snap.files, ...step(BARE) };
    await env.sql`insert into config_revisions (id, files, content_hash) values ('cf_bare', ${env.sql.json(files as never)}, ${contentHash(files)}) on conflict do nothing`;
    await env.sql`update threads set config_rev = 'cf_bare' where id = ${th}`;
    await apply(step(PREPARED));
    expect(await offerTo("has", th)).toBeNull();
    const { reasons } = await why(env.ctx, ada, th);
    expect(reasons).toEqual([expect.stringMatching(/^pinned to r\d+'s run .* in workspace monorepo, without the worktree its prepare.sh needs; the active .*: mue repin /), `@has: ${LACKS}`, "@lacks: does not advertise environment web"]);
    await w.threadVerb(env.ctx, ada, th, "repin");
    expect((await offerTo("has", th))?.prepare).toBe("npm ci\n");
  });
  test("an override or a reroute keeps it, and a reroute cannot take the worktree away", async () => {
    const th = await post("envs/prep");
    await overrideRun(env.ctx, ada, th, { run: { adapter: "t3code", provider: "codex", model: "gpt-6.1-sol", effort: "high" } });
    expect((await offerTo("has", th))?.prepare).toBe("npm ci\n");
    expect(await said(setReroute(env.ctx, ada, "envs/prep", { fields: { worktree: false }, reason: "test" }))).toEqual(["bad_run", "envs/prep keeps its worktree: the prepare.sh of environment web runs only there"]);
    await setReroute(env.ctx, ada, "envs/prep", { fields: { runtime_mode: "auto" }, reason: "test" });
    await runs("lacks", false);
    const next = await post("envs/prep");
    expect(await offerTo("lacks", next)).toBeNull();
    expect((await offerTo("has", next))?.prepare).toBe("npm ci\n");
  });
  test("a failed one leaves the end of its log on the thread, fenced, storable and without the claim's secrets", async () => {
    await apply({ "secrets.yaml": `${env.snap.files["secrets.yaml"] ?? ""}\nnpm: { description: x, var: NPM_TOKEN, agent_visible: true }\n`, ...step(PREPARED) });
    await setSecret(env.ctx, ada, "npm", "npm-secret-value");
    await apply({ "channels/envs/prep/channel.yaml": channel("prep", PREPARED).replace("process:\n", "process:\n  secrets: [npm]\n").replace("access:\n", "access:\n  secrets: [npm]\n") });
    const th = await post("envs/prep"), o = (await offerTo("has", th))!;
    await w.hostClaimActivate(env.ctx, id("has"), o.claim_id);
    await w.report(env.ctx, id("has"), o.claim_id, { outcome: "run_failed", error: "prepare.sh ended with exit code 3", stderr_tail: `FIRST${"x".repeat(5000)}\0 npm ERR! npm-secret-value LAST` });
    const [m] = await env.sql<{ body: string }[]>`select body from messages where thread_id = ${th} and kind = 'event' order by created_at desc, id desc limit 1`;
    expect(m!.body).toContain("Run ended: run_failed. The thread is ready again.");
    expect(m!.body).toContain("prepare.sh ended with exit code 3");
    expect(m!.body).toContain("npm ERR! [secret:npm] LAST");
    expect(m!.body).not.toContain("FIRST");
    expect((await w.getThread(env.sql, th)).state).toBe("ready");
  });

  describe("cut short by its wrapper", () => {
    const cut = { outcome: "host_terminating", error: "the wrapper restarted while prepare.sh ran", preparing: true };
    const failed = { outcome: "run_failed", error: "prepare.sh ended with exit code 1" };
    /** One run of the thread that ends so, on `has`'s wrapper or another of its own; what the thread is then. */
    const end = async (th: string, outcome: Parameters<typeof w.report>[3], host = id("has")) => {
      const o = (await w.offer(env.ctx, { memberId: id("has"), hostId: host }, th))!;
      await w.hostClaimActivate(env.ctx, host, o.claim_id);
      await w.report(env.ctx, host, o.claim_id, outcome);
      return (await w.getThread(env.sql, th)).state;
    };
    const last = async (th: string) => (await env.sql<{ body: string }[]>`select body from messages where thread_id = ${th} and kind = 'event' order by created_at desc, id desc limit 1`)[0]!.body;
    const asked = (th: string) => env.sql<{ id: string; body: string }[]>`select id, body from questions where thread_id = ${th} and answered_at is null`;

    test("it goes back to the queue twice; the third in a row waits for a person, whose answer starts the count again", async () => {
      const th = await post("envs/prep");
      for (const n of [1, 2]) {
        expect(await end(th, cut)).toBe("ready");
        expect(await last(th)).toStartWith(`The wrapper stopped or restarted while prepare.sh ran; the thread is ready again (attempt ${n}/2).`);
      }
      expect(await end(th, cut)).toBe("waiting");
      const why = "The wrapper stopped or restarted while prepare.sh ran, 3 times in a row: the script may be taking its wrapper down.";
      expect(await last(th)).toStartWith(`${why} The thread waits for a person.`);
      const [q] = await asked(th);
      expect(q!.body).toStartWith(`${why} So Mue stopped relaunching this thread.`);
      await w.answerAsk(env.ctx, ada, q!.id, "Run it again");
      expect([await end(th, cut), await end(th, cut), await end(th, cut)]).toEqual(["ready", "ready", "waiting"]);
    });
    test("on an ephemeral wrapper too it counts as no failed run", async () => {
      await advertise("has", [{ name: "web" }], "hs_enbrief");
      await env.sql`update hosts set adverts = adverts || '{"prepares": true}' where id = 'hs_enbrief'`;
      const th = await post("envs/prep");
      for (const outcome of [cut, cut, failed]) expect(await end(th, outcome, "hs_enbrief")).toBe("ready");
      await env.sql`update hosts set pruned_at = now() where id = 'hs_enbrief'`;
    });
    test("between failures, neither limit is escaped", async () => {
      const th = await post("envs/prep");
      const states = [];
      for (const outcome of [cut, cut, failed, cut, cut, failed, cut, failed]) states.push(await end(th, outcome));
      expect(states).toEqual([...Array(7).fill("ready"), "waiting"]);
      expect((await asked(th))[0]!.body).toContain("3 runs in a row ended without an exit");
    });
    test("a host shutdown without a prepare.sh stays without a limit, and breaks the count of failed runs", async () => {
      const th = await post("envs/plain");
      const stopped = { outcome: "host_terminating" };
      for (const outcome of [stopped, stopped, stopped, stopped, failed, failed, stopped, failed]) expect(await end(th, outcome)).toBe("ready");
      expect(await last(th)).toStartWith("Run ended: run_failed. The thread is ready again.");
    });
  });
});

describe("overrides and reroutes", () => {
  const sol = { adapter: "t3code", provider: "codex", model: "gpt-6.1-sol", effort: "high" };
  test("an override keeps it: only what a wrapper that has it offers can be named", async () => {
    const th = await post("envs/video");
    await overrideRun(env.ctx, ada, th, { run: sol });
    expect(await offerTo("lacks", th)).toBeNull();
    expect((await offerTo("has", th))?.run).toMatchObject({ model: "gpt-6.1-sol", environment: "media" });
    const other = await post("envs/video");
    await advertise("has");
    expect(await said(overrideRun(env.ctx, ada, other, { run: sol }))).toEqual(["run_not_offered", expect.stringContaining(`offers ${SOL} in workspace monorepo with environment media; offered: nothing`)]);
  });
  test("a reroute keeps it, and goes only to agents that have it", async () => {
    await setReroute(env.ctx, ada, "envs/video", { fields: { run: sol }, reason: "test" });
    const th = await post("envs/video");
    expect(await offerTo("lacks", th)).toBeNull();
    expect((await offerTo("has", th))?.run).toMatchObject({ model: "gpt-6.1-sol", environment: "media" });
    await liftReroute(env.ctx, ada, "envs/video");
    expect(await said(setReroute(env.ctx, ada, "envs/video", { fields: { run: sol, agents: ["lacks"] }, reason: "test" }))).toEqual(["run_not_offered", expect.stringContaining(`${SOL} in workspace monorepo with environment media`)]);
    const agents = (await rerouteOptions(env.ctx, ada, "envs/video")).agents;
    expect(["has", "lacks"].map((h) => agents.find((a) => a.handle === h)!).map((a) => [a.runs, a.wrappers.length])).toEqual([[[OPUS, SOL], 1], [[], 0]]);
  });
});

describe("a lead", () => {
  test("wakes on a wrapper that has its channel's environment, and its project says when none does", async () => {
    await apply({ "ops/installation.yaml": `${env.snap.files["ops/installation.yaml"]!.trimEnd()}\nleads: envs/leads\n` });
    await advertise("has");
    const { lead_thread: lt } = await content.createProject(env.ctx, ada, { slug: "envlead", title: "Lead", goal: "Go.", lead: "has" });
    await w.reply(env.ctx, ada, lt!, "Go on.");
    const wake = () => w.offer(env.ctx, id("has"), null, false, "lead");
    expect(await wake()).toBeNull();
    expect((await why(env.ctx, ada, lt!)).reasons).toEqual(["@has's wrapper does not have environment media, which #envs/leads asks for (process.run.environment)."]);
    await advertise("has", [{ name: "media", hash }]);
    const asked = await why(env.ctx, ada, lt!);
    expect([asked.reasons, asked.environment]).toEqual([[], { name: "media", hash, on: [{ agent: "has", running: hash, state: `built from the pinned definition ${hash.slice(0, 12)}` }] }]);
    const o = (await wake())!;
    expect([line(o.prompt), await recorded(lt!)]).toEqual([expect.stringContaining("`media`, built from the pinned definition"), { environment: "media", environment_hash: hash, environment_running: hash }]);
  });
});

test("a lead has no worktree: one whose channel's environment has a prepare.sh does not wake, and its project says why", async () => {
  await apply({ ...WEB, "channels/envs/leads/channel.yaml": channel("leads", ", environment: web, worktree: true", "[]"), "ops/installation.yaml": `${env.snap.files["ops/installation.yaml"]!.replace(/\nleads: .*/, "").trimEnd()}\nleads: envs/leads\n` });
  await env.sql`update hosts set adverts = adverts || '{"environments": [{"name": "web"}], "prepares": true}' where id = ${id("has")}`;
  const { lead_thread: lt } = await content.createProject(env.ctx, ada, { slug: "preplead", title: "Lead", goal: "Go.", lead: "has" });
  await w.reply(env.ctx, ada, lt!, "Go on.");
  expect(await w.offer(env.ctx, id("has"), null, false, "lead")).toBeNull();
  expect((await why(env.ctx, ada, lt!)).reasons).toEqual([expect.stringContaining("#envs/leads asks for environment web, whose prepare.sh runs only in a step's own worktree. A lead has none, so @has does not start.")]);
});

describe("going back", () => {
  const T3 = "adapter: t3code, workspace: main, provider: claudeAgent, model: m", FACTORY = "adapter: factory, workspace: main, model: gemini-4-neon";
  const step = (run: string, name: string, base = "") => ({ [`channels/${name}/channel.yaml`]: `schema: 1\nid: ch_${name}\ntitle: ${name}\n${base ? `extends: ${base}\n` : ""}process:\n  run: { ${run} }\n` });
  const FILES: Files = {
    ...step(`${T3}, environment: media # why\n `, "own"), ...step(`${FACTORY}, environment: droid`, "cloud"),
    "channels/_shared.yaml": "process:\n  run: { workspace: main, model: gemini-4-neon, environment: media }\n",
    ...step("adapter: t3code, provider: claudeAgent, model: m", "based", "../_shared.yaml"), ...step("adapter: factory, model: gemini-4-neon", "cloudbased", "../_shared.yaml"),
  };
  const envs = (files: Files) => Object.fromEntries([...compile("cf_x", { ...env.snap.files, ...files }).channels.values()].filter((c) => /^(own|cloud|based|cloudbased)$/.test(c.path)).map((c) => [c.path, c.run!.environment]));
  test("takes a wrapper's step's out, from a shared base too, and leaves each cloud run its own", () => {
    expect(envs(FILES)).toEqual({ own: "media", cloud: "droid", based: "media", cloudbased: "media" });
    const out = droppedStepEnvironments(FILES);
    expect(Object.keys(out).sort()).toEqual(["channels/_shared.yaml", "channels/cloudbased/channel.yaml", "channels/own/channel.yaml"]);
    expect(envs({ ...FILES, ...out })).toEqual({ own: undefined, cloud: "droid", based: undefined, cloudbased: "media" });
    expect(droppedStepEnvironments({ ...FILES, ...out })).toEqual({});
  });
  test("drop-step-environments does so in every stored revision, a pinned one too, and changes nothing when it cannot change a file", async () => {
    const rows = () => env.sql<{ id: string; files: Files; content_hash: string }[]>`select id, files, content_hash from config_revisions order by number`;
    const pinned = await post("envs/video");
    // Taking the key out would leave `title` pointing at nothing.
    const files = { ...(await active(env.ctx)).files, ...step(`${T3}, environment: &e media`, "own") };
    files["channels/own/channel.yaml"] = files["channels/own/channel.yaml"]!.replace("title: own\n", "") + "title: *e\n";
    compile("cf_x", files);
    await env.sql`insert into config_revisions (id, files, content_hash) values ('cf_anchor', ${env.sql.json(files as never)}, ${contentHash(files)})`;
    const stored = await rows();
    await expect(dropStepEnvironments(env.ctx)).rejects.toThrow("channels/own/channel.yaml: ");
    expect(await rows()).toEqual(stored);
    await env.sql`delete from config_revisions where id = 'cf_anchor'`;

    expect((await dropStepEnvironments(env.ctx)).revisions).toBeGreaterThan(1);
    for (const r of await rows()) {
      expect(Object.entries(r.files).filter(([p, t]) => p.endsWith("channel.yaml") && t.includes("environment:"))).toEqual([]);
      expect(r.content_hash).toBe(contentHash(r.files));
      compile("cf_x", r.files);
    }
    env.ctx.snapshots.clear();
    expect((await active(env.ctx)).environments.has("media")).toBe(true);
    const [th] = await env.sql<{ config_rev: string }[]>`select config_rev from threads where id = ${pinned}`;
    expect((await snapshotFor(env.ctx, th!.config_rev)).channels.get("ch_envideo")!.run!.environment).toBeUndefined();
    expect(await dropStepEnvironments(env.ctx)).toEqual({ revisions: 0 });
  });
});
