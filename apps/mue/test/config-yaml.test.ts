// What a configuration change may hold, and what reading it costs: any member or claim may send any files to
// config.validate, so the texts known to cost far more than their size are read quickly or refused
// (src/domain/config-yaml.ts), a file is text or null, and YAML and paths have a size limit where a change enters. A stored revision still compiles, whatever it holds.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Glob } from "bun";
import { parse as library } from "yaml";
import type { Actor } from "../src/domain/access.ts";
import { compile, ConfigError, type Files } from "../src/domain/config.ts";
import { parse, parseDocument } from "../src/domain/config-yaml.ts";
import { authenticate, createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { buildApp } from "../src/server/http.ts";
import * as w from "../src/server/work.ts";
import { seedFiles } from "../src/server/seed.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { cpuMs } from "./cpu-time.ts";

const lines = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i)).join("");
const said = (f: () => unknown): string => {
  try {
    return JSON.stringify(f()) ?? "undefined";
  } catch (e) {
    return `refused: ${(e as Error).message}`;
  }
};
/** CPU time, best of 3: a busy host slows one run, not each. */
const best = (under: number, f: () => unknown): number => {
  let ms = Infinity;
  for (let i = 0; i < 3 && ms >= under; i++) ms = Math.min(ms, cpuMs(f));
  return ms;
};
const KEYS = lines(16_000, (i) => `key${i}: 1\n`);
const RUN = "  run: { adapter: t3code, workspace: m, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n";

describe("the parser", () => {
  test("reads and refuses what the library does, in its words", () => {
    for (const text of [
      "", "# nothing\n", "a: 1\nb: [x, {c: 2}]\n", "a: |\n  one\n  two\nb: >-\n  x\n  y\n", "- 1\n- [a, b]\n", "? [a, b]\n: 1\n",
      // Keys that repeat, by value; NaN equals nothing, and a string is not the number it spells.
      "a: 1\na: 2\n", "{a: 1, a: 2}", "x:\n  - {b: 1, c: 2, b: 3}\n", "1: a\n0x1: b\n", "? \n: 1\n~: 2\n", ".nan: 1\n.nan: 2\n", "1: 2\n'1': 3\n", "-0: 1\n0: 2\n",
      "c: 1\nb: {z: 1, z: 2}\nc: 2\n", "%YAML 1.1\n--- !!omap\n- a: {x: 1, y: 2}\n",
      // Aliases: the last anchor of the name before it, in keys too, and merge keys where the file says YAML 1.1.
      "a: &x {k: 1}\nb: *x\nc: {<<: *x}\n", "%YAML 1.1\n---\na: &x {k: 1}\nc: {<<: *x, z: 1}\nd: {<<: [*x, {q: 1}]}\n", "a: &a 1\nb: &a 2\nc: *a\n", "&k a: 1\nb: *k\n", "a: &x 1\n*x : 3\n", "a: *nope\n",
      "a: [\n", "a: b: c\n", "a: 'x\n", "{a: 1", "\tx: 1", "a: 1\n---\nb: 1\n", "a: b\n c: d\n",
    ]) expect(said(() => parse(text))).toBe(said(() => library(text)));
    expect(parse("a: &x {k: [1]}\nb: *x\n")).toEqual({ a: { k: [1] }, b: { k: [1] } });
  });

  test("a document to edit keeps its comments and aliases, and says where its first error is", () => {
    const text = "# top\na: &x { k: 1 } # one\nb: *x\n";
    expect(parseDocument(text).toString()).toBe(text);
    expect(parseDocument("a: 1\na: 2\n").errors.map((e) => e.message)).toEqual([expect.stringMatching(/^Map keys must be unique at line 2, column 1:/)]);
  });

  /** Read as new configuration, on a count of its own. */
  const fresh = (text: string) => parse(text, { size: 0 });
  const USES = /^the value of one anchor stands more than 100 times in the file/;
  const LARGE = /^aliases, extends and what channels inherit stand for more than 4 MB in all/;
  test("new aliases: none inside its own value, no anchor's value more than 100 times as the library counts them, 1,000 in a file", () => {
    expect(() => fresh("a: &a [1, *a]\n")).toThrow("the alias *a is inside the value it names");
    const uses = (n: number, of = "1") => `a: &x ${of}\nb: [${lines(n, () => "*x , ")}]\n`;
    expect(fresh(uses(99))).toEqual(library(uses(99)));
    expect(() => fresh(uses(100))).toThrow(USES);
    expect(() => library(uses(100))).toThrow(/^Excessive alias count/);
    // Uses multiply: 40 of a value that holds 3 of another.
    const nested = `a: &a 1\nb: &b [*a , *a , *a ]\nc: [${lines(40, () => "*b , ")}]\n`;
    expect(() => library(nested)).toThrow(/^Excessive alias count/);
    expect(() => fresh(nested)).toThrow(USES);
    const doubled = `a0: &a0 [1, 2]\n${lines(40, (i) => `a${i + 1}: &a${i + 1} [*a${i}, *a${i}]\n`)}`;
    expect(best(400, () => expect(() => fresh(doubled)).toThrow(USES))).toBeLessThan(400);
    const many = (n: number) => `a: [${lines(n, (i) => `&a${i} 1, *a${i} , `)}]\n`;
    expect(fresh(many(1_000))).toEqual({ a: Array(2_000).fill(1) });
    expect(() => fresh(many(1_001))).toThrow("more than 1000 aliases in one file");
    // One within an aliased value counts again at each use of that value: 8 here.
    const within = (n: number) => `a: [${lines(n, (i) => `&a${i} 1, `)}]\nb: &b [${lines(n, (i) => `*a${i} , `)}]\nc: [${lines(8, () => "*b , ")}]\n`;
    expect(fresh(within(110))).toEqual(library(within(110))); // 110 + 8 * 111 = 998
    expect(() => fresh(within(111))).toThrow("more than 1000 aliases in one file");
    // An anchor named again means its last value, inside the value it was first given too.
    expect(fresh("a: &a [&a 1, *a ]\nb: *a\n")).toEqual({ a: [1, 1], b: 1 });
  });

  test("at most 2,000 anchors in a new file, one name given again and again too", () => {
    const anchors = (n: number, name: (i: number) => string) => `a: [${lines(n, (i) => `&${name(i)} 1,`)}]\n`;
    for (const name of [(i: number) => `a${i}`, () => "a"]) {
      expect(fresh(anchors(2_000, name))).toEqual({ a: Array(2_000).fill(1) });
      expect(() => fresh(anchors(2_001, name))).toThrow("more than 2000 anchors in one file");
      expect(parse(anchors(2_001, name))).toEqual({ a: Array(2_001).fill(1) }); // a stored revision's
    }
    // A merge key still merges.
    const merged = "%YAML 1.1\n---\na: &x {k: 1}\nb: {<<: *x}\nc: {!!str <<: *x}\n";
    expect(fresh(merged)).toEqual({ a: { k: 1 }, b: { k: 1 }, c: { k: 1 } });
  });

  test("the text aliases stand for is bounded, and a list or a map is no key", () => {
    const large = "x".repeat(128 * 1024);
    expect(fresh(`a: &x ${large}\nb: [${lines(20, () => "*x , ")}]\n`)).toMatchObject({ a: large });
    expect(() => fresh(`a: &x ${large}\nb: [${lines(40, () => "*x , ")}]\n`)).toThrow(LARGE);
    for (const key of ["[a]", "{a: 1}", "[]"]) expect(() => fresh(`? ${key}\n: 1\n`)).toThrow("a key of a map is a list or a map: a key is text");
    expect(() => fresh("a: &x [1]\n*x : 2\n")).toThrow("a key of a map is a list or a map");
    expect(fresh("a: &x k\n*x : 2\n")).toEqual({ a: "k", k: 2 });
    // 9,000 aliases in a key: 14 s, and the server out of memory from four such files. 1,000 maps in one another's keys: over a minute.
    const hostile = [`a: &d ${"x".repeat(200_000)}\n? [${lines(9_000, () => "*d , ")}]\n: 1\n`, `x: ${"{? ".repeat(1_000)}a${"}".repeat(1_000)}\n`];
    for (const text of hostile) expect(best(500, () => expect(() => fresh(text)).toThrow("a key of a map is a list or a map"))).toBeLessThan(500);
  });

  test("new lists and maps nest at most 20 deep, counted before aliases are looked up", () => {
    const deep = (n: number) => `a: &x 1\nb: ${"[".repeat(n - 1)}*x ${"]".repeat(n - 1)}\n`; // the file's own map is one
    expect(fresh(deep(20))).toEqual(library(deep(20)));
    expect(() => fresh(deep(21))).toThrow("lists and maps are more than 20 deep in one another");
    expect(() => fresh(lines(21, (i) => `${" ".repeat(i)}a:\n`))).toThrow("more than 20 deep");
    expect(parse(deep(21))).toEqual(library(deep(21))); // a stored revision's
    // One alias and lists 3,000 deep, 6 KB: 1.6 s. Not much deeper: from about 5,000 the parser may run out of stack first.
    expect(best(500, () => expect(() => fresh(deep(3_000))).toThrow("more than 20 deep"))).toBeLessThan(500);
  });

  test("a date or binary data is no key in new configuration, through an alias too", () => {
    const refused = "a key of a map is a date or binary data: a key is text";
    for (const text of ["%YAML 1.1\n---\n2001-01-01: 1\n", "!!timestamp 2001-01-01: 1\n", "!!binary aGk=: 1\n", "a: &x !!binary aGk=\n*x : 1\n", "%YAML 1.1\n---\na: &x 2001-01-01\nb: {*x : 1}\n"]) {
      expect(() => fresh(text)).toThrow(refused);
      expect(() => parse(text)).not.toThrow();
    }
    // Text, numbers, booleans and nothing are keys still, and a date is a value.
    for (const text of ["2001-01-01: 1\n1: 2\ntrue: 3\n~: 4\n", "%YAML 1.1\n---\na: 2001-01-01\n<<: {b: 1}\n"]) expect(fresh(text)).toEqual(library(text));
  });

  test("!!omap is refused in new configuration, by any spelling of its tag, and read in a stored revision", () => {
    for (const text of ["a: !!omap [b: 1]\n", "%YAML 1.1\n---\na: !!omap\n- b: 1\n", "a: !<tag:yaml.org,2002:omap> [b: 1]\n"]) {
      expect(() => fresh(text)).toThrow("!!omap is not taken in configuration");
      expect(parse(text)).toEqual(library(text));
    }
  });

  const n = 128 * 1024;
  // ~100-250 ms each on an idle host.
  test.each<[string, string]>([
    ["keys of a block map", KEYS], // ~2 s
    ["keys of a flow map", `{${lines(16_000, (i) => `k${i},`)}}`], // ~2 s
    ["errors on one line", "]".repeat(n)], // ~9 s
    ["bad directives", "%\n".repeat(n / 2)], // ~1 s
    ["aliases in an anchored list", `x:\n${lines(3_500, (i) => `  - &a${i} 1\n`)}y: &b [${lines(3_500, (i) => `*a${i} , `)}]\nz: *b\n`], // ~1.6 s
  ])("a shape the library alone takes seconds or minutes over is read quickly: %s", (_, text) => {
    expect(best(900, () => said(() => parse(text)))).toBeLessThan(900);
  }, 60_000);

  test("every file that reads configuration reads it here, not with the library's own parsers", () => {
    // These parse no configuration: documents, projects and their plans (workspace files), a wrapper's own file, an ask's
    // or a project's YAML on the command line, and the browser's own copies.
    const others = ["domain/config-yaml.ts", "domain/doc-pages.ts", "server/content.ts", "host/main.ts", "cli/main.ts", "web/"];
    const root = new URL("../src/", import.meta.url).pathname;
    const direct = [...new Glob("**/*.{ts,tsx}").scanSync(root)].filter((f) => !others.some((o) => f.startsWith(o))
      && [...readFileSync(root + f, "utf8").matchAll(/^import ([^;]*?) from "yaml";/gm)].some((m) => /\bparse|\* as|^\w/.test(m[1]!.replace(/^type /, ""))));
    expect(direct).toEqual([]);
  });
});

describe("compile", () => {
  let files: Files;
  beforeAll(async () => {
    files = await seedFiles({ handle: "ada", name: "Ada" });
  });
  const problems = (extra: Files, fresh = true): string[] => {
    try {
      compile("cf_x", { ...files, ...extra }, { fresh });
      return [];
    } catch (e) {
      return (e as ConfigError).invalid.map((i) => `${i.path}: ${i.message}`);
    }
  };

  // ~100-300 ms each on an idle host; seconds with the library's own check.
  test.each<[string, Files, number]>([
    ["an environment", { "environments/media/environment.yaml": KEYS, "environments/media/build.sh": "x\n" }, 1],
    ["a telemetry policy", { "telemetry/web.yaml": KEYS }, 1],
    ["a database", { "databases/main.yaml": KEYS }, 1],
    ["a lead template", { "policies/leads/one.md": `---\n${KEYS}---\nLead.\n` }, 1],
    ["a channel", { "channels/many/channel.yaml": KEYS }, 1],
    ["the secrets", { "secrets.yaml": lines(16_000, (i) => `key-${i}: {}\n`) }, 0],
  ])("16,000 keys cost little in %s", (_, extra, invalid) => {
    let found = -1;
    expect(best(1_000, () => { found = problems(extra).length; })).toBeLessThan(1_000);
    expect(found).toBe(invalid);
  }, 60_000);

  const shared = (channels: number, exits: number): Files => ({
    "channels/_shared.yaml": `process:\n${RUN}  exits:\n${lines(exits, (i) => `    e${i}: { kind: settle }\n`)}`,
    ...Object.fromEntries(Array.from({ length: channels }, (_, i) => [`channels/x${i}/channel.yaml`, `schema: 1\nid: ch_x${i}\ntitle: X${i}\nextends: ../_shared.yaml\n`])),
  });

  test("a base is read once for all the channels that extend it, and each stays its own", () => {
    const own = { ...shared(2, 2), "channels/x1/channel.yaml": "schema: 1\nid: ch_x1\ntitle: X1\nextends: ../_shared.yaml\nprocess:\n  exits:\n    e0: { kind: settle, description: mine }\n" };
    const { channels } = compile("cf_x", { ...files, ...own }, { fresh: true });
    expect(channels.get("ch_x1")!.process.exits!["e0"]).toEqual({ kind: "settle", description: "mine" });
    expect(channels.get("ch_x0")!.process.exits!["e0"]).toEqual({ kind: "settle" });
    // Every channel hears of a base's mistake, and of a cycle.
    expect(problems({ ...shared(2, 1), "channels/_shared.yaml": "a: [\n" }).filter((p) => /^channels\/x[01]\/channel\.yaml: Flow sequence/.test(p))).toHaveLength(2);
    expect(problems({ ...shared(2, 1), "channels/_shared.yaml": "extends: _other.yaml\n", "channels/_other.yaml": "extends: _shared.yaml\n" }).filter((p) => /extends cycle through/.test(p))).toHaveLength(2);
  });

  test("at most 10 bases extend one another in new configuration, whichever file is read first", () => {
    const chain = (n: number): Files => Object.fromEntries(Array.from({ length: n }, (_, i) => [`channels/_b${i}.yaml`, i ? `extends: _b${i - 1}.yaml\n` : "ops: { priority: 7 }\n"]));
    const channel = (id: string, base: string): Files => ({ [`channels/${id}/channel.yaml`]: `schema: 1\nid: ch_${id}\ntitle: T\nextends: ../${base}.yaml\n` });
    const ten = { ...chain(10), ...channel("m", "_b9") };
    expect(compile("cf_x", { ...files, ...ten }, { fresh: true }).channels.get("ch_m")!.ops.priority).toBe(7);
    const refused = "more than 10 bases extend one another";
    const eleven = { ...chain(11), ...channel("m", "_b10") };
    expect(problems(eleven)).toEqual([`channels/m/channel.yaml: ${refused}`]);
    expect(problems(eleven, false)).toEqual([]);
    // The ten are read already for #m when #z comes to them by one more; and the other way round.
    expect(problems({ ...eleven, ...ten, ...channel("z", "_b10") })).toEqual([`channels/z/channel.yaml: ${refused}`]);
    expect(problems({ ...eleven, ...channel("a", "_b4"), ...channel("m", "_b9"), ...channel("z", "_b10") })).toEqual([`channels/z/channel.yaml: ${refused}`]);
    expect(problems({ ...files, ...chain(3), "channels/_b0.yaml": "extends: _b2.yaml\n", ...channel("m", "_b2") })).toEqual([expect.stringContaining("extends cycle through")]);
  });

  const many = shared(200, 700); // ~280,000 values from 40 KB
  test("what channels take from bases is bounded in new configuration", () => {
    const refused = problems(many);
    expect(refused.length).toBeGreaterThan(0);
    for (const p of refused) expect(p).toMatch(/^channels\/.+\/channel\.yaml: aliases, extends and what channels inherit stand for more than 4 MB in all/);
  }, 60_000);

  test("a stored revision compiles, whatever its channels take from bases", () => {
    expect(problems(many, false)).toEqual([]);
  }, 60_000);

  test("1,000 channels on a base of 20 exits, far more than any installation, are accepted", () => {
    expect(problems(shared(1_000, 20))).toEqual([]);
  }, 60_000);

  test("what channels take from bases is bounded by its text too: 300 on a base with one text of 200 KB were 61 MB of errors", () => {
    const text = { ...shared(300, 1), "channels/_shared.yaml": `process:\n  on_error: { channel: ${"x".repeat(200_000)} }\n` };
    expect(problems(text).filter((p) => p.includes("stand for more than 4 MB"))).not.toEqual([]);
  }, 60_000);

  test("so is what channels inherit from their parents: 10,000 lists of 60,000 grants took 29 s and 5 GB", () => {
    const channel = (id: string, more = "") => `schema: 1\nid: ch_${id}\ntitle: T\n${more}`;
    const tree = (channels: number, grants: number): Files => ({
      "channels/p/channel.yaml": channel("p", `access: { grants: { read: [${lines(grants, () => "all,")}] } }\n`),
      ...Object.fromEntries(Array.from({ length: channels }, (_, i) => [`channels/p/x${i}/channel.yaml`, channel(`x${i}`)])),
    });
    expect(problems(tree(100, 1_000))).toEqual([]);
    const refused = problems(tree(20, 60_000));
    expect(refused.length).toBeGreaterThan(0);
    for (const p of refused) expect(p).toMatch(/what channels inherit stand for more than 4 MB in all/);
    expect(problems(tree(20, 60_000), false)).toEqual([]);
  }, 60_000);

  test("what is accepted as new compiles as a stored revision, on a server with only the library's limits too", () => {
    const teams = (n: number) => `${files["people/teams.yaml"]!.trimEnd()}\n  a: { title: &t T }\n${lines(n, (i) => `  t${i}: { title: *t }\n`)}`;
    expect(problems({ "people/teams.yaml": teams(98) })).toEqual([]);
    expect(problems({ "people/teams.yaml": teams(98) }, false)).toEqual([]);
    expect(() => library(teams(98))).not.toThrow();
    // One short alias 150 times: that server refuses it, so this one does not accept it.
    expect(problems({ "people/teams.yaml": teams(150) })[0]).toMatch(/^people\/teams\.yaml: the value of one anchor stands more than 100 times/);
    expect(() => library(teams(150))).toThrow(/^Excessive alias count/);
    // A stored revision may hold anything, a list for a key too.
    expect(() => compile("cf_x", { ...files, "channels/_unused.yaml": "? [a]\n: 1\n" })).not.toThrow();
  });
});

describe("where a change enters", () => {
  let env: TestEnv;
  let app: ReturnType<typeof buildApp>;
  let ada: Actor;
  let owner: string, member: string, agent: string; // tokens: ada's, bob's, and a claim's
  const id = (h: string) => env.snap.byHandle.get(h)!;

  async function call(method: string, path: string, token: string, body: unknown): Promise<{ status: number; json: Record<string, any> }> {
    const res = await app.fetch(new Request(`http://test${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  }
  const draft = async (files: Record<string, unknown>) => (await call("POST", "/v1/config/drafts", owner, { files, title: "t" })).json as { id: string; version: number; diff_hash: string };
  /** The same `files` at each place a change enters, `config.drafts.update` on a draft of its own. */
  async function everywhere(files: unknown): Promise<[string, { status: number; json: Record<string, any> }][]> {
    const d = await draft({ "people/note.md": "x\n" });
    return [
      ["validate", await call("POST", "/v1/config/validate", owner, { files })],
      ["create", await call("POST", "/v1/config/drafts", owner, { files, title: "t" })],
      ["update", await call("PATCH", `/v1/config/drafts/${d.id}`, owner, { version: d.version, files })],
    ];
  }

  beforeAll(async () => {
    process.env["MUE_LOG"] = "0";
    env = await testEnv();
    app = buildApp(env.ctx);
    ada = env.actor("ada");
    const d = await createDraft(env.ctx, ada.memberId, {
      "people/members/bob.yaml": "id: mb_cybob\nname: Bob\nkind: human\nrole: member\nteams: [people]\n",
      "channels/inputs/channel.yaml": `schema: 1\nid: ch_inputs\ntitle: Inputs\nprocess:\n${RUN}  exits:\n    done:\n      kind: settle\naccess:\n  grants:\n    work: [member:claude]\n`,
    }, "config yaml test");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    env.snap = await active(env.ctx);
    await env.sql`insert into hosts (member_id, adverts) values (${id("claude")}, ${env.sql.json({
      workspaces: ["m"], capacity: 5, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
    } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
    owner = (await createSession(env.ctx, ada.memberId, "cli"));
    member = (await createSession(env.ctx, id("bob"), "cli"));
    const th = await w.postRoot(env.ctx, ada, "inputs", { title: "Work", body: "Do it." });
    agent = (await w.offer(env.ctx, id("claude"), th.id))!.claim_token!;
    await w.claim(env.ctx, (await authenticate(env.ctx, agent)).actor, th.id);
  });
  afterAll(() => env.close());

  const FILES = ["environments/media/build.sh", "environments/media/boot.sh", "environments/media/prepare.sh", "environments/media/environment.yaml", "secrets.yaml", "channels/inputs/prompt.md", "policies/leads/one.md"];
  test("a value that is not text is a 400 naming its file, for every kind of file, at every entrance", async () => {
    for (const [value, got] of [[5, "a number"], [0, "a number"], [true, "a boolean"], [false, "a boolean"], [{ text: "x" }, "an object"], [["x"], "a list"]] as const) {
      const wrong = Object.fromEntries(FILES.map((f) => [f, value]));
      for (const [where, r] of await everywhere({ ...wrong, "people/note.md": "fine\n" })) {
        expect([where, r.status, r.json["code"]]).toEqual([where, 400, "bad_file"]);
        expect(r.json["invalid"]).toEqual(FILES.map((path) => ({ path, message: `the file's content must be a string (got ${got})` })));
      }
    }
    // One wrong file beside a whole environment: boot.sh and prepare.sh used to pass, build.sh was a 500.
    const media = { "environments/media/environment.yaml": "description: Media\n", "environments/media/build.sh": "x\n" };
    for (const f of FILES.slice(0, 3)) for (const [where, r] of await everywhere({ ...media, [f]: 5 })) expect([f, where, r.status]).toEqual([f, where, 400]);
  });

  test("files that is no map of files is a 400; none at all, and null for a file, mean what they did", async () => {
    for (const files of [["x"], "x", 5, true]) for (const [where, r] of await everywhere(files)) expect([where, r.status, r.json["code"]]).toEqual([where, 400, "bad_file"]);
    expect((await call("POST", "/v1/config/validate", owner, {})).json).toMatchObject({ ok: true });
    for (const [where, r] of await everywhere({ "channels/inputs/channel.yaml": null })) expect([where, r.status]).toEqual([where, 200]);
    const gone = await draft({ "channels/inputs/channel.yaml": null });
    expect(gone).toMatchObject({ files: { "channels/inputs/channel.yaml": null } });
  });

  test("a draft kept from before the check: it does not merge, and an update that mends the file makes it whole", async () => {
    const media = { "environments/kept/environment.yaml": "description: Kept\n", "environments/kept/build.sh": "x\n" };
    const d = await draft(media);
    await env.sql`update config_drafts set files = files || ${env.sql.json({ "environments/kept/boot.sh": 5 } as never)} where id = ${d.id}`;
    expect(await call("POST", `/v1/config/drafts/${d.id}/merge`, owner, { expected_version: d.version, diff_hash: d.diff_hash })).toMatchObject({ status: 400, json: { code: "bad_file", invalid: [{ path: "environments/kept/boot.sh" }] } });
    expect((await call("PATCH", `/v1/config/drafts/${d.id}`, owner, { version: d.version, files: { "environments/kept/prepare.sh": "x\n" } })).status).toBe(400);
    const mended = await call("PATCH", `/v1/config/drafts/${d.id}`, owner, { version: d.version, files: { "environments/kept/boot.sh": "x\n" } });
    expect(mended.status).toBe(200);
    expect((await call("POST", `/v1/config/drafts/${d.id}/merge`, owner, { expected_version: mended.json["version"], diff_hash: mended.json["diff_hash"] })).status).toBe(200);
  });

  const KB = 1024;
  /** A valid file of exactly `bytes`. */
  const padded = (start: string, bytes: number) => `${start}#${"é".repeat(Math.floor((bytes - start.length - 2) / 2))}${"x".repeat((bytes - start.length) % 2)}\n`;
  test("YAML over the limit is refused before it is parsed, in each file and in one change together", async () => {
    const name = "people/teams.yaml", teams = env.snap.files[name]!;
    expect(Buffer.byteLength(padded(teams, 256 * KB))).toBe(256 * KB);
    for (const [where, r] of await everywhere({ [name]: padded(teams, 256 * KB) })) expect([where, r.status]).toEqual([where, 200]);
    for (const path of [name, "environments/media/environment.yaml", "policies/leads/one.md"]) {
      for (const [where, r] of await everywhere({ [path]: padded(teams, 256 * KB + 1) })) {
        expect([where, r.status, r.json["code"], r.json["invalid"]]).toEqual([where, 422, "config_invalid", [{ path, message: "the file is 257 KB: a configuration file is at most 256 KB" }]]);
      }
    }
    // Other text has no limit of its own: a prompt, a script.
    expect((await call("POST", "/v1/config/validate", owner, { files: { "channels/inputs/prompt.md": "x".repeat(300 * KB) } })).status).toBe(200);
    const five = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`people/extra${i}.yaml`, padded("a: 1\n", 240 * KB)]));
    for (const [where, r] of await everywhere(five)) expect([where, r.status, r.json["invalid"]]).toEqual([where, 422, [{ path: "", message: "the YAML files changed are 1200 KB together: at most 1024 KB in one change, so split it" }]]);
    // A draft does not grow past it one update at a time.
    const [last, ...rest] = Object.entries(five);
    const d = await draft(Object.fromEntries(rest));
    expect((await call("PATCH", `/v1/config/drafts/${d.id}`, owner, { version: d.version, files: Object.fromEntries([last!]) })).status).toBe(422);
  });

  test("a path over 500 characters is refused at every entrance, before anything reads it", async () => {
    const long = `channels/${"a".repeat(479)}/channel.yaml`;
    expect(long).toHaveLength(501);
    for (const value of ["schema: 1\nid: ch_long\ntitle: Long\n", null]) for (const [where, r] of await everywhere({ [long]: value })) {
      expect([where, r.status, r.json["code"], r.json["invalid"]]).toEqual([where, 422, "bad_path", [{ path: long, message: "the path is 501 characters: at most 500" }]]);
    }
    const longest = `channels/${"a".repeat(478)}/channel.yaml`;
    expect(longest).toHaveLength(500);
    for (const [where, r] of await everywhere({ [longest]: "schema: 1\nid: ch_long\ntitle: Long\n" })) expect([where, r.status]).toEqual([where, 200]);
  });

  /** The best of 3 of what config.validate costs the server, in CPU time, with its answer. */
  async function validated(files: Files, under: number): Promise<{ ms: number; status: number; size: number; first: string }> {
    let ms = Infinity, size = 0, r = { status: 0, json: {} as Record<string, any> };
    for (let i = 0; i < 3 && ms >= under; i++) {
      const t = process.cpuUsage();
      r = await call("POST", "/v1/config/validate", member, { files });
      const { user, system } = process.cpuUsage(t);
      ms = Math.min(ms, (user + system) / 1000);
      size = JSON.stringify(r.json).length;
    }
    return { ms, status: r.status, size, first: r.json["invalid"]?.[0]?.message ?? "" };
  }
  const four = (text: string): Files => Object.fromEntries([0, 1, 2, 3].map((i) => [`telemetry/w${i}.yaml`, text]));
  const upTo = (n: number, s: string) => s.repeat(Math.floor(n / s.length));

  // Each took 2 s or more; ~10 to 500 ms on an idle host.
  test.each<[string, string]>([
    ["]", upTo(256 * KB, "]")], ["] on lines", upTo(256 * KB, "]\n")], ["}", upTo(256 * KB, "}")], ["bad directives", upTo(256 * KB, "%\n")],
    ["errors in one document", `{${upTo(255 * KB, "'a' 'b' ")}}`],
  ])("512 KB of errors through config.validate stall nobody, reading stops at the first: %s", async (_, text) => {
    const { ms, status, size } = await validated({ "telemetry/w0.yaml": text, "telemetry/w1.yaml": text }, 1_500);
    expect([status, ms < 1_500, size < 10 * KB]).toEqual([422, true, true]);
  }, 60_000);

  test("a little text that stands for much is refused at once, in few words", async () => {
    const large = "x".repeat(128 * 1024);
    const shapes: Record<string, Files> = {
      "maps in the keys of maps, 2 KB": { "telemetry/web.yaml": `x: ${"{? ".repeat(500)}a${"}".repeat(500)}\n` }, // ~8 s
      "aliases of a large text in a key": four(`a: &d ${"x".repeat(200_000)}\n? [${lines(9_000, () => "*d , ")}]\n: 1\n`), // out of memory
      "a large text in a field errors quote": { "people/teams.yaml": `teams:\n  a: { title: &d ${large} }\n${lines(2_000, (i) => `  t${i}: { manager: *d }\n`)}` }, // 262 MB
      "a large text in many descriptions": { "channels/bomb/channel.yaml": `schema: 1\nid: ch_bomb\ntitle: B\nprocess:\n${RUN}  exits:\n    e: { kind: settle, description: &d ${large} }\n${lines(2_900, (i) => `    e${i}: { kind: settle, description: *d }\n`)}` },
    };
    for (const [shape, files] of Object.entries(shapes)) {
      const { ms, status, size } = await validated(files, 1_500);
      expect([shape, status, ms < 1_500, size < 100 * KB]).toEqual([shape, 422, true, true]);
    }
  }, 60_000);

  const deep = (n: number, text: number) => `a: &x 1\nb: *x\nc:\n${upTo(text, ` - ${"[".repeat(n)}${"]".repeat(n)}\n`)}`;
  /** 990 aliases in a map that 8 others merge, each time looking every one up among all the anchors. */
  const merges = (key: string, anchors = 75_000) => `%YAML 1.1\n---\np: [${"&p,".repeat(anchors)}1]\nt: [${lines(990, (i) => `&t${i} 1,`)}1]\ns: &s {${lines(990, (i) => `k${i}: *t${i}, `)}z: 1}\n${lines(8, (i) => `m${i}: {${key}: *s}\n`)}`;
  // ~10 ms to 1 s each on an idle host.
  test.each<[string, Files, string]>([
    ["an alias and lists 1,000 deep", { "telemetry/web.yaml": deep(1_000, 100 * KB) }, "more than 20 deep"], // 7 s
    ["date keys beside anchors", four(`%YAML 1.1\n---\n${lines(2_000, (i) => `- &a${i} 1\n`)}- {${upTo(120 * KB, "? 2001-01-01 , ")}}\n`), "a key of a map is a date"], // 10 s
    ["merge keys beside anchors", { "telemetry/w0.yaml": merges("<<"), "telemetry/w1.yaml": merges("<<") }, "more than 2000 anchors"], // 6 to 12 s
    ["merge keys tagged as text", { "telemetry/w0.yaml": merges("!!str <<"), "telemetry/w1.yaml": merges("!!str <<") }, "more than 2000 anchors"], // the library merges on these too
    ["merge keys in many small files", Object.fromEntries(Array.from({ length: 44 }, (_, i) => [`telemetry/w${i}.yaml`, merges("<<", 1_000)])), "more than 1000 aliases"], // 5 s
    ["!!omap", { "telemetry/web.yaml": `!!omap\n${lines(20_000, (i) => `- k${i}: 1\n`)}` }, "!!omap is not taken"], // 4 s for 1 MB
    ["14,000 bases in a chain", { // out of memory
      ...Object.fromEntries(Array.from({ length: 14_000 }, (_, i) => [`channels/_b${i}.yaml`, i ? `extends: _b${i - 1}.yaml` : "{}"])),
      "channels/long/channel.yaml": "schema: 1\nid: ch_long\ntitle: L\nextends: ../_b13999.yaml\n",
    }, "more than 10 bases"],
    ["a path of 400 KB", { [`channels/${"a/".repeat(200 * KB)}channel.yaml`]: "schema: 1\nid: ch_long\ntitle: L\n" }, "at most 500"], // 22 s
  ])("stalls nobody: %s", async (_, files, why) => {
    const { ms, status, size, first } = await validated(files, 3_000);
    expect([status, ms < 3_000, size < 10 * KB]).toEqual([422, true, true]);
    expect(first).toContain(why);
  }, 60_000);

  test("problems are cut to size: a long name in each of thousands was 780 MB", async () => {
    const files = { "secrets.yaml": `? ${"s".repeat(100_000)}\n: { grants: { use: [${lines(20_000, () => "x,")}] } }\n` };
    const { status, size } = await validated(files, 3_000);
    expect([status, size < 1.2 * KB * KB]).toEqual([422, true]);
    const { json } = await call("POST", "/v1/config/validate", member, { files });
    expect(json["invalid"]).toHaveLength(1_001);
    expect(json["invalid"][1].message).toHaveLength(1_001);
    expect(json["invalid"].at(-1)).toEqual({ path: "", message: expect.stringMatching(/^and \d+ more problems$/) });
  }, 60_000);

  test("16,000 keys through config.validate cost the server little, from a member or a claim", async () => {
    const files = { "environments/media/environment.yaml": KEYS, "environments/media/build.sh": "x\n" };
    for (const token of [member, agent]) {
      let ms = Infinity;
      for (let i = 0; i < 3 && ms >= 1_000; i++) {
        const t = process.cpuUsage();
        const r = await call("POST", "/v1/config/validate", token, { files });
        const { user, system } = process.cpuUsage(t);
        ms = Math.min(ms, (user + system) / 1000);
        expect([r.status, r.json["invalid"].map((x: { path: string }) => x.path)]).toEqual([422, ["environments/media/environment.yaml"]]);
      }
      expect(ms).toBeLessThan(1_000); // ~150 ms on an idle host, ~3 s with the library's own check
    }
  }, 60_000);
});
