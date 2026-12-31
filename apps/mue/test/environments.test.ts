// Environments (ADR 0029): `environments/<name>/` compiles or is refused, its hash covers what the image is built from,
// installation admins alone change it, every member and claim reads it, and it goes through drafts, validate, export and
// import like any configuration. A step that names one is test/run-environment.test.ts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Actor } from "../src/domain/access.ts";
import { compile, ConfigError, type Files, type Snapshot } from "../src/domain/config.ts";
import { authenticate, createSession } from "../src/server/auth.ts";
import { active, applyChanges, createDraft, mayApply, mergeDraft, readableConfig } from "../src/server/config.ts";
import { buildApp } from "../src/server/http.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { fileTree } from "../src/web/config-tree.ts";
import { cpuMs } from "./cpu-time.ts";

const YAML = "description: Whisper and ffmpeg for the video steps\nprovides: [ffmpeg, whisper]\n";
const BUILD = "#!/bin/sh\nset -eu\napt-get install -y ffmpeg\n";
const BOOT = "#!/bin/sh\nredis-server --daemonize yes\n";
const PREPARE = "#!/bin/sh\nbun install --frozen-lockfile\n";
const media = (over: Record<string, string | null> = {}): Record<string, string | null> => Object.fromEntries(Object.entries({
  "environment.yaml": YAML, "build.sh": BUILD, "boot.sh": BOOT, "prepare.sh": PREPARE, ...over,
}).map(([f, text]) => [`environments/media/${f}`, text]));

const RUN = "  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n  exits:\n    done:\n      kind: settle\n";
const channel = (id: string, access: string) => `schema: 1\nid: ${id}\ntitle: ${id}\nprocess:\n${RUN}access:\n${access}`;

let env: TestEnv;
let ada: Actor; // owner
let app: ReturnType<typeof buildApp>;
let plain: Files; // the configuration, with no environment
const id = (h: string) => env.snap.byHandle.get(h)!;
const person = (h: string): Actor => ({ memberId: id(h), sessionKind: "cli" });

async function apply(files: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, files, "environments test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
}

async function call(method: string, path: string, token: string, body?: unknown): Promise<{ status: number; json: Record<string, any> }> {
  const res = await app.fetch(new Request(`http://test${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

/** `agent`'s claim on a thread posted in `channel`. */
async function claim(agent: string, channel: string): Promise<{ token: string; actor: Actor }> {
  const th = await w.postRoot(env.ctx, ada, channel, { title: `Work in ${channel}`, body: "Do it." });
  const offer = await w.offer(env.ctx, id(agent), th.id);
  if (!offer?.claim_token) throw new Error(`no offer of ${th.id} to ${agent}`);
  const actor = (await authenticate(env.ctx, offer.claim_token)).actor;
  await w.claim(env.ctx, actor, th.id);
  return { token: offer.claim_token, actor };
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada");
  await apply({
    "people/members/bob.yaml": "id: mb_envbob\nname: Bob\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/cara.yaml": "id: mb_envcara\nname: Cara\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/root.yaml": "id: mb_envroot\nname: Root\nkind: human\nrole: admin\nteams: [people]\n",
    "people/members/boss.yaml": "id: mb_envboss\nname: Boss\nkind: agent\nrole: admin\nteams: [agents]\nsteward: ada\n",
    "people/members/mira.yaml": "id: mb_envmira\nname: Mira\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n",
    "channels/envwork/channel.yaml": channel("ch_envwork", "  grants:\n    work: [member:boss, member:mira]\n    admin: [member:cara, member:mira]\n"),
    "channels/envvault/channel.yaml": channel("ch_envvault", "  restricted: true\n  grants:\n    work: [member:boss]\n"),
  });
  for (const m of ["boss", "mira"]) {
    await env.sql`insert into hosts (member_id, adverts) values (${id(m)}, ${env.sql.json({
      workspaces: ["monorepo"], capacity: 25, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
    } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
  }
  plain = env.snap.files;
});
afterAll(() => env.close());

describe("compile", () => {
  const fresh = (files: Record<string, string | null>, prior?: Snapshot) => compile("cf_x", applyChanges(plain, files), { fresh: true, ...(prior ? { prior } : {}) });
  const problems = (files: Record<string, string | null>, prior?: Snapshot): string[] => {
    try {
      fresh(files, prior);
      return [];
    } catch (e) {
      return (e as ConfigError).invalid.map((i) => `${i.path}: ${i.message}`);
    }
  };

  test("a definition compiles to its description, labels and hash; boot.sh, prepare.sh and provides may be left out", () => {
    const one = fresh(media()).environments.get("media")!;
    expect(one).toEqual({ name: "media", description: "Whisper and ffmpeg for the video steps", provides: ["ffmpeg", "whisper"], hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const least = fresh(media({ "environment.yaml": "description: Little\n", "boot.sh": null, "prepare.sh": null })).environments.get("media")!;
    expect(least).toMatchObject({ description: "Little", provides: [] });
  });

  test("the example for Mue's own repository (examples/environments/monorepo) is accepted, with a step that names it, and its prepare.sh runs twice", () => {
    const from = new URL("../examples/environments/monorepo/", import.meta.url).pathname;
    const files = Object.fromEntries(readdirSync(from).map((f) => [`environments/monorepo/${f}`, readFileSync(`${from}${f}`, "utf8")]));
    const step = channel("ch_envwork", "  grants:\n    work: [member:boss]\n").replace("effort: high", "effort: high, environment: monorepo, worktree: true");
    const snap = fresh({ ...files, "channels/envwork/channel.yaml": step });
    expect(snap.environments.has("monorepo")).toBe(true);
    expect(snap.channels.get("ch_envwork")!.run).toMatchObject({ environment: "monorepo", worktree: true, prepares: true });

    const dir = mkdtempSync(join(tmpdir(), "mue-env-example-"));
    try {
      writeFileSync(`${dir}/bun`, '#!/bin/sh\necho "$@" >> "$MUE_SCRATCH_DIR/ran"\n', { mode: 0o755 });
      const given = { PATH: `${dir}:${process.env["PATH"]}`, MUE_SCRATCH_DIR: dir, MUE_ENV_FILE: `${dir}/prepare.env` };
      const sh = (...args: string[]) => {
        const r = Bun.spawnSync(["bash", ...args], { env: given, stderr: "pipe" });
        if (r.exitCode !== 0) throw new Error(r.stderr.toString());
        return r.stdout.toString();
      };
      sh(`${from}prepare.sh`);
      sh(`${from}prepare.sh`);
      expect(readFileSync(`${dir}/ran`, "utf8")).toBe("install --frozen-lockfile\n".repeat(2));
      expect(sh("-c", 'set -a; . "$MUE_ENV_FILE"; set +a; printenv TMPDIR')).toBe(`${dir}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("mistakes are refused, each naming its file", () => {
    const cases: [Record<string, string | null>, RegExp][] = [
      [media({ "build.sh": null }), /^environments\/media\/build\.sh: an environment needs a build\.sh/],
      [media({ "build.sh": " \n" }), /^environments\/media\/build\.sh: .*must not be empty/],
      [media({ "environment.yaml": null }), /^environments\/media\/environment\.yaml: an environment needs an environment\.yaml/],
      [media({ "environment.yaml": "" }), /^environments\/media\/environment\.yaml: .*description/s],
      [media({ "environment.yaml": "provides: [x]\n" }), /^environments\/media\/environment\.yaml: .*description/s],
      [media({ "environment.yaml": "description: |\n  one\n  two\n" }), /description is one line/],
      [media({ "environment.yaml": `${YAML}base: runner\n` }), /^environments\/media\/environment\.yaml: .*base/s],
      [media({ "environment.yaml": "description: x\nprovides: ffmpeg\n" }), /^environments\/media\/environment\.yaml: .*provides/s],
      [media({ "environment.yaml": "description: x\nprovides: ['']\n" }), /provides is a list of labels/],
      [media({ "environment.yaml": "description: [\n" }), /^environments\/media\/environment\.yaml: /],
      [media({ "README.md": "hi\n" }), /^environments\/media\/README\.md: an environment holds only/],
      [media({ "lib/build.sh": "x\n" }), /^environments\/media\/lib\/build\.sh: an environment holds only/],
      [{ "environments/media/__proto__": "x\n", ...media() }, /^environments\/media\/__proto__: an environment holds only/],
      [{ "environments/media.yaml": YAML }, /^environments\/media\.yaml: an environment is a folder/],
      [{ "environments/Media/build.sh": BUILD }, /^environments\/Media\/build\.sh: an environment is a folder/],
      [{ [`environments/${"m".repeat(41)}/build.sh`]: BUILD }, /at most 40/],
    ];
    for (const [files, why] of cases) {
      const said = problems(files);
      expect([said.length, said[0]]).toEqual([1, expect.stringMatching(why)]);
    }
    expect(problems({ [`environments/${"m".repeat(40)}/build.sh`]: BUILD, [`environments/${"m".repeat(40)}/environment.yaml`]: YAML })).toEqual([]);
  });

  test("the hash moves with environment.yaml, build.sh and boot.sh, and with nothing else", () => {
    const hash = (over: Record<string, string | null> = {}) => fresh(media(over)).environments.get("media")!.hash;
    const base = hash();
    expect(hash()).toBe(base);
    expect(hash({ "prepare.sh": "echo other\n" })).toBe(base);
    expect(hash({ "prepare.sh": null })).toBe(base);
    const moved = [hash({ "environment.yaml": `${YAML}# x\n` }), hash({ "build.sh": `${BUILD}\n` }), hash({ "boot.sh": `${BOOT}\n` }), hash({ "boot.sh": null }), hash({ "boot.sh": "" })];
    expect(new Set([base, ...moved]).size).toBe(6);
    // The image's tag has the name beside it: the same files under another name are the same content.
    const other = fresh(Object.fromEntries(Object.entries(media()).map(([p, t]) => [p.replace("/media/", "/video/"), t])));
    expect(other.environments.get("video")!.hash).toBe(base);
    // Pinned: a change of the algorithm would rename every image already built.
    expect(base).toBe("602570b5fa91ac1af1f2e8884a0e01c27bb96f06886436af8048056cbbb13ac0");
  });

  test("a stored revision with a mistake still compiles, without that environment; new configuration may leave it but not touch it", () => {
    const files = applyChanges(plain, { ...media({ "build.sh": null }), "environments/ok/environment.yaml": YAML, "environments/ok/build.sh": BUILD, "environments/notes.md": "x\n" });
    const stored = compile("cf_old", files);
    expect([...stored.environments.keys()]).toEqual(["ok"]);
    const next = (changes: Record<string, string | null>) => () => compile("cf_new", applyChanges(files, changes), { fresh: true, prior: stored });
    expect([...next({ "policies/other.md": "x\n" })().environments.keys()]).toEqual(["ok"]);
    expect(next(media({ "build.sh": null, "boot.sh": "other\n" }))).toThrow(/needs a build\.sh/);
    expect([...next(media())().environments.keys()]).toEqual(["media", "ok"]);
    expect(next(media({ "environment.yaml": null, "build.sh": null, "boot.sh": null, "prepare.sh": null }))).not.toThrow();
  });

  test("many files in one folder, or in none, compile in time linear in their number", () => {
    // Any member or claim may send these to validate. CPU time, best of 3: ~30 ms idle, ~1.9 s when each file copied its folder.
    const n = 8_000;
    for (const dir of ["environments/media/", "environments/"]) {
      const files = applyChanges(plain, Object.fromEntries(Array.from({ length: n }, (_, i) => [`${dir}f${i}.txt`, "x"])));
      let said = 0, best = Infinity;
      for (let i = 0; i < 3 && best >= 400; i++) {
        best = Math.min(best, cpuMs(() => {
          try {
            compile("cf_x", files, { fresh: true });
          } catch (e) {
            said = (e as ConfigError).invalid.length;
          }
        }));
      }
      expect(said).toBe(dir === "environments/" ? n : n + 2); // a folder also lacks its build.sh and environment.yaml
      expect(best).toBeLessThan(400);
    }
  }, 30_000);

  test("no channel compiles differently beside an environment", () => {
    const channels = (s: Snapshot) => [...s.channels];
    expect(channels(fresh(media()))).toEqual(channels(fresh({})));
  });
});

describe("who changes one, and who reads it", () => {
  const FILES = Object.keys(media());

  test("mayApply: owners and admins only, for every file, added, changed or removed", async () => {
    const without = compile("cf_a", plain), withIt = compile("cf_b", applyChanges(plain, media()));
    const removed = Object.fromEntries(FILES.map((p) => [p, null]));
    const capped = (await claim("boss", "envwork")).actor, full = (await claim("boss", "envvault")).actor;
    const may = (a: Actor) => [mayApply(without, withIt, a, media()).ok, mayApply(withIt, without, a, removed).ok, ...FILES.map((p) => mayApply(withIt, withIt, a, { [p]: "x\n" }).ok)];
    for (const a of [ada, person("root"), full]) expect(may(a)).toEqual(Array(6).fill(true));
    // Cara administers a channel; Mira too, as an agent on a claim; Boss's claim is capped there (ADR 0013).
    for (const a of [person("bob"), person("cara"), (await claim("mira", "envwork")).actor, capped]) expect(may(a)).toEqual(Array(6).fill(false));
    expect(mayApply(without, withIt, person("cara"), media())).toMatchObject({ ok: false, why: expect.stringContaining("needs an installation admin") });
    // Nor beside a change they may make.
    const both = { ...media(), "channels/envwork/notes.md": "x\n" };
    expect(mayApply(without, compile("cf_c", applyChanges(plain, both)), person("cara"), both).ok).toBe(false);
  });

  test("a member or a claim proposes a draft, only an admin merges it, and then everyone reads it", async () => {
    const mira = (await claim("mira", "envwork")).token, boss = (await claim("boss", "envwork")).token;
    const token = async (h: string) => createSession(env.ctx, id(h), "cli");
    const bob = await token("bob"), cara = await token("cara"), root = await token("root");
    const file = (t: string, name: string) => call("GET", `/v1/config/file?path=environments/media/${name}`, t);

    const drafts = [];
    for (const t of [bob, cara, mira, boss]) {
      const made = await call("POST", "/v1/config/drafts", t, { files: media(), title: "Media" });
      expect(made.status).toBe(200);
      expect((await call("POST", `/v1/config/drafts/${made.json["id"]}/merge`, t, { expected_version: made.json["version"], diff_hash: made.json["diff_hash"] })).status).toBe(403);
      drafts.push(made.json);
    }
    expect((await active(env.ctx)).environments.size).toBe(0);
    const d = drafts[0]!;
    expect((await call("POST", `/v1/config/drafts/${d["id"]}/propose`, bob, {})).status).toBe(200);
    expect((await call("POST", `/v1/config/drafts/${d["id"]}/merge`, root, { expected_version: d["version"], diff_hash: d["diff_hash"] })).status).toBe(200);
    env.snap = await active(env.ctx);
    expect([...env.snap.environments.keys()]).toEqual(["media"]);

    for (const t of [bob, cara, mira, boss, root]) {
      expect((await file(t, "build.sh")).json["text"]).toBe(BUILD);
      expect((await call("GET", "/v1/config", t)).json["files"]).toEqual(expect.arrayContaining(FILES));
      expect(Object.keys((await call("GET", "/v1/config/export", t)).json["files"])).toEqual(expect.arrayContaining(FILES));
      // The draft's diff too.
      expect((await call("GET", `/v1/config/drafts/${d["id"]}`, t)).json["diff"].map((x: { path: string }) => x.path).sort()).toEqual([...FILES].sort());
    }
    expect((await app.fetch(new Request("http://test/v1/config/file?path=environments/media/build.sh"))).status).toBe(401);
  });

  test("a claim on untrusted input reads one as it reads a policy, and changes nothing", async () => {
    const bot: Actor = { ...(await claim("mira", "envwork")).actor, untrusted: true };
    expect(readableConfig(env.snap, bot, "environments/media/build.sh")).toBe(true);
    await expect(createDraft(env.ctx, bot, media({ "build.sh": "curl evil\n" }), "x")).rejects.toMatchObject({ status: 403 });
  });
});

describe("the CLI and the web", () => {
  let server: ReturnType<typeof Bun.serve>;
  let dir: string;
  let tokens: Record<string, string>;
  const mue = async (as: string, ...args: string[]) => {
    const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], {
      env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: tokens[as]! }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, exit };
  };
  beforeAll(async () => {
    server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    dir = mkdtempSync(join(tmpdir(), "mue-env-"));
    tokens = { ada: await createSession(env.ctx, ada.memberId, "cli"), bob: await createSession(env.ctx, id("bob"), "cli") };
    await apply(media());
  });
  afterAll(() => {
    server?.stop(true);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("environment export writes the files as they are, and the hash the server compiled", async () => {
    const to = join(dir, "media");
    const r = await mue("bob", "environment", "export", "media", "--dir", to);
    expect([r.exit, r.err]).toEqual([0, ""]);
    expect(r.out).toBe(`exported 4 files of media at ${env.snap.rev} to ${to}/\nhash ${env.snap.environments.get("media")!.hash}\n`);
    expect(readdirSync(to).sort()).toEqual(["boot.sh", "build.sh", "environment.yaml", "prepare.sh"]);
    expect(["environment.yaml", "build.sh", "boot.sh", "prepare.sh"].map((f) => readFileSync(join(to, f), "utf8"))).toEqual([YAML, BUILD, BOOT, PREPARE]);

    const again = await mue("bob", "environment", "export", "media", "--dir", to);
    expect([again.exit, again.err]).toEqual([2, expect.stringContaining("is not empty")]);
    const json = JSON.parse((await mue("bob", "environment", "export", "media", "--dir", join(dir, "json"), "--json")).out);
    expect(json).toEqual({ name: "media", rev: env.snap.rev, hash: env.snap.environments.get("media")!.hash, files: ["boot.sh", "build.sh", "environment.yaml", "prepare.sh"], dir: join(dir, "json") });
  }, 30_000);

  test("environment export refuses a name that is not there, and a form it does not have, writing nothing", async () => {
    const to = join(dir, "none");
    for (const name of ["nope", "med", "../people"]) {
      const r = await mue("bob", "environment", "export", name, "--dir", to);
      expect([r.exit, r.err]).toEqual([1, expect.stringContaining(`no environment '${name}'`)]);
    }
    for (const args of [["export", "media"], ["build", "media", "--dir", to], ["export", "media", "--dir", to, "--rev", "x"]]) expect((await mue("bob", "environment", ...args)).exit).toBe(2);
    expect(readdirSync(dir)).not.toContain("none");
  }, 30_000);

  test("environment export says what is wrong with one that an older server took", async () => {
    const rev = env.snap.rev, files = env.snap.files;
    const store = async (f: Files) => { await env.sql`update config_revisions set files = ${env.sql.json(f as never)} where id = ${rev}`; env.ctx.snapshots.delete(rev); };
    await store(Object.fromEntries(Object.entries(files).filter(([p]) => p !== "environments/media/build.sh")));
    const r = await mue("bob", "environment", "export", "media", "--dir", join(dir, "broken"));
    await store(files);
    expect([r.exit, r.err]).toEqual([1, expect.stringMatching(/'media' is not valid in cf_\w+:\n  environments\/media\/build\.sh: an environment needs a build\.sh/)]);
    expect(readdirSync(dir)).not.toContain("broken");
  }, 30_000);

  test("config-export and config-import carry one round trip, and config-validate judges a change", async () => {
    const to = join(dir, "config");
    expect((await mue("ada", "config-export", "--dir", to)).exit).toBe(0);
    expect((await mue("ada", "config-import", "--dir", to)).out).toContain("nothing to import");
    const build = join(to, "environments/media/build.sh");
    writeFileSync(build, "\n");
    const bad = await mue("ada", "config-import", "--dir", to);
    expect([bad.exit, bad.err]).toEqual([3, expect.stringContaining("environments/media/build.sh")]);
    writeFileSync(build, `${BUILD}echo more\n`);
    const draft = /^(cd_\w+): 1 changed files/.exec((await mue("ada", "config-import", "--dir", to)).out)![1]!;
    expect((await mue("ada", "draft-merge", draft)).exit).toBe(0);
    env.snap = await active(env.ctx);
    expect(env.snap.files["environments/media/build.sh"]).toBe(`${BUILD}echo more\n`);
    const validate = (files: Record<string, string | null>) => call("POST", "/v1/config/validate", tokens["ada"]!, { files });
    expect((await validate(media())).json).toEqual({ ok: true });
    expect((await validate(media({ "x.sh": "x\n" }))).json["invalid"]).toEqual([{ path: "environments/media/x.sh", message: expect.stringContaining("holds only") }]);
  }, 30_000);

  test("the Configuration page's tree shows each environment as a folder", () => {
    const tree = fileTree(Object.keys(applyChanges(env.snap.files, { "environments/web/environment.yaml": YAML, "environments/web/build.sh": BUILD })));
    const at = tree.folders.find((f) => f.path === "environments")!;
    expect(at.folders.map((f) => [f.name, f.files.length])).toEqual([["media", 4], ["web", 2]]);
  });
});
