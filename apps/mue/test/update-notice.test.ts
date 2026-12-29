// Stale CLI, wrapper and skill notices: the server names its release on /v1 answers, the CLI compares (stderr only),
// and `mue skill` keeps a saved copy of the operating skill current.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { issueTicket } from "../src/server/auth.ts";
import { buildApp } from "../src/server/http.ts";
import { readRelease, releaseHeaders, type ServerRelease } from "../src/server/release.ts";
import { behind, NOTICE_EVERY_MS, noticeLines, printNotice, skillHash, STALE_SECONDS, unknownVerbHint, wrapperNote, type Release } from "../src/cli/update-notice.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

const DAY = 86400;
const rel = (version: string, buildTime: number | null, hash: string | null = null): Release => ({ version, buildTime, skillHash: hash });

describe("behind", () => {
  const mine = { version: "0.1.0+aaa", buildTime: 1000 * DAY };
  test("a week or more behind on the same major.minor is behind; less is not", () => {
    expect(STALE_SECONDS).toBe(7 * DAY);
    expect(behind(mine, rel("0.1.0+bbb", 1006 * DAY))).toBeNull();
    expect(behind(mine, rel("0.1.0+bbb", 1007 * DAY))).toEqual({ days: 7 });
  });
  test("a newer major or minor is behind at any age; a newer patch, an older server or the same version is not", () => {
    expect(behind(mine, rel("0.2.0+bbb", 1000 * DAY))).toEqual({ days: 0 });
    expect(behind(mine, rel("1.0.0+bbb", null))).toEqual({ days: null });
    expect(behind(mine, rel("0.1.1+bbb", 1001 * DAY))).toBeNull();
    expect(behind({ version: "0.3.0+aaa", buildTime: 0 }, rel("0.2.0+bbb", 100 * DAY))?.days).toBe(100); // older version, far newer build
    expect(behind({ version: "0.3.0+aaa", buildTime: 100 * DAY }, rel("0.2.0+bbb", 0))).toBeNull();
    expect(behind(mine, rel("0.1.0+aaa", 2000 * DAY))).toBeNull();
  });
  test("a dev build or a server that names no version is never behind", () => {
    expect(behind({ version: "dev", buildTime: null }, rel("9.0.0+x", 1e9))).toBeNull();
    expect(behind(mine, { version: null, buildTime: 2000 * DAY })).toBeNull();
  });
});

describe("noticeLines", () => {
  const mine = { version: "0.1.0+aaa", buildTime: 1000 * DAY };
  const server = "https://mue.example";
  test("a stale CLI is told the upgrade command and to restart wrappers", () => {
    const n = noticeLines({ server, mine, release: rel("0.1.0+bbb", 1010 * DAY), inClaim: false, skill: null });
    expect(n.urgent).toBe(false);
    expect(n.lines).toHaveLength(1);
    expect(n.lines[0]).toContain("10 days behind the server's 0.1.0+bbb");
    expect(n.lines[0]).toContain(`mue upgrade --server ${server}`);
    expect(n.lines[0]).toContain('systemctl --user restart "mue-host*"');
  });
  test("a 400 or 404 is urgent only from a CLI behind the server; a commit apart it says nothing, in a claim or not", () => {
    const near = rel("0.1.0+bbb", 1001 * DAY);
    for (const status of [400, 404]) for (const inClaim of [false, true]) expect(noticeLines({ server, mine, release: near, status, inClaim, skill: null })).toEqual({ lines: [], urgent: false });
    const far = rel("0.1.0+bbb", 1010 * DAY);
    for (const status of [400, 404]) {
      const n = noticeLines({ server, mine, release: far, status, inClaim: false, skill: null });
      expect(n.urgent).toBe(true);
      expect(n.lines[0]).toContain("may be a verb or flag it does not know yet");
    }
    for (const status of [401, 500]) {
      const n = noticeLines({ server, mine, release: far, status, inClaim: false, skill: null });
      expect(n.urgent).toBe(false);
      expect(n.lines[0]).not.toContain("may be a verb");
    }
    expect(noticeLines({ server, mine: { version: "dev", buildTime: null }, release: far, status: 404, inClaim: false, skill: null }).lines).toEqual([]);
  });
  test("an unknown verb on another version than the server's: if a newer skill named it, upgrade (in a claim: never restart)", () => {
    const o = { verb: "frob", server, mine, inClaim: false };
    expect(unknownVerbHint({ ...o, release: rel("0.1.0+bbb", null) })).toBe(`this CLI is 0.1.0+aaa, the server 0.1.0+bbb: if a newer Mue skill named 'frob', run mue upgrade --server ${server}`);
    expect(unknownVerbHint({ ...o, inClaim: true, release: rel("0.1.0+bbb", null) })).toContain("never restart it from a claim");
    // A CLI newer than the server: `mue upgrade` would be a downgrade.
    expect(unknownVerbHint({ ...o, release: rel("0.1.0+bbb", 999 * DAY) })).toBeNull();
    expect(unknownVerbHint({ ...o, release: rel("0.1.0+bbb", 1001 * DAY) })).toContain("mue upgrade");
    expect(unknownVerbHint({ ...o, release: rel("0.1.0+aaa", null) })).toBeNull();
    expect(unknownVerbHint({ ...o, release: null })).toBeNull();
    expect(unknownVerbHint({ ...o, mine: { version: "dev", buildTime: null }, release: rel("0.1.0+bbb", null) })).toBeNull();
  });
  test("inside a claim: no restart advice and no skill check (the wrapper hands the claim the server's skill)", () => {
    const skill = { server, hash: "old", path: "/x/SKILL.md", updated_at: "" };
    const n = noticeLines({ server, mine, release: rel("0.1.0+bbb", 1010 * DAY, "new"), inClaim: true, skill });
    expect(n.lines).toHaveLength(1);
    expect(n.lines[0]).toContain("never restart it from a claim");
    expect(n.lines[0]).not.toContain("systemctl");
    expect(n.lines[0]).not.toContain("upgrades itself"); // untrue of an ephemeral wrapper
  });
  test("a saved skill whose hash differs from the server's is behind; another server's saved skill is not compared", () => {
    const skill = { server, hash: "old", path: "/x/SKILL.md", updated_at: "" };
    const release = rel("0.1.0+aaa", 1000 * DAY, "new");
    expect(noticeLines({ server, mine, release, inClaim: false, skill }).lines).toEqual([`mue: your saved Mue skill (/x/SKILL.md) is behind the server's: refresh it with mue skill update (or read ${server}/skill/SKILL.md)`]);
    expect(noticeLines({ server, mine, release, inClaim: false, skill: { ...skill, hash: "new" } }).lines).toEqual([]);
    expect(noticeLines({ server, mine, release, inClaim: false, skill: { ...skill, server: "https://other" } }).lines).toEqual([]);
  });
});

describe("printNotice", () => {
  const server = "https://mue.example";
  const base = { server, mine: { version: "0.1.0+aaa", buildTime: 0 }, release: rel("0.1.0+bbb", 30 * DAY), inClaim: false, skill: null };
  test("routine notices at most once per server in 6 hours; forced and urgent ones always; MUE_NO_UPDATE_NOTICE=1 none", () => {
    const configDir = mkdtempSync(`${tmpdir()}/mue-notice-`);
    const out: string[] = [];
    const write = (s: string) => void out.push(s);
    const t = 1_000_000_000_000;
    expect(printNotice({ ...base, configDir, force: false, now: t, write })).toHaveLength(1);
    expect(printNotice({ ...base, configDir, force: false, now: t + NOTICE_EVERY_MS - 1, write })).toEqual([]);
    expect(printNotice({ ...base, server: "https://other", configDir, force: false, now: t + 1, write })).toHaveLength(1);
    expect(printNotice({ ...base, configDir, force: true, now: t + 2, write })).toHaveLength(1);
    expect(printNotice({ ...base, status: 404, configDir, force: false, now: t + 3, write })).toHaveLength(1);
    expect(printNotice({ ...base, configDir, force: false, now: t + 3 + NOTICE_EVERY_MS, write })).toHaveLength(1);
    expect(out).toHaveLength(5);
    process.env["MUE_NO_UPDATE_NOTICE"] = "1";
    try {
      expect(printNotice({ ...base, configDir, force: true, now: t + 10 * NOTICE_EVERY_MS, write })).toEqual([]);
    } finally {
      delete process.env["MUE_NO_UPDATE_NOTICE"];
    }
    rmSync(configDir, { recursive: true, force: true });
  });
});

test("wrapperNote: one line naming the upgrade, only when the wrapper is behind", () => {
  expect(wrapperNote({ version: "0.1.0+a", buildTime: 0 }, rel("0.1.0+b", 6 * DAY), "http://s")).toBeNull();
  const note = wrapperNote({ version: "0.1.0+a", buildTime: 0 }, rel("0.1.0+b", 9 * DAY), "http://s")!;
  expect(note.split("\n")).toHaveLength(1);
  expect(note).toContain("9 days behind");
  expect(note).toContain("`mue upgrade --server http://s`");
});

describe("server release", () => {
  let dir: string;
  beforeAll(() => (dir = mkdtempSync(`${tmpdir()}/mue-release-`)));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  test("from the manifest: build_time first, else built_at; the skill hash is the CLI's", async () => {
    writeFileSync(`${dir}/skill.md`, "# skill\n");
    writeFileSync(`${dir}/m1.json`, JSON.stringify({ version: "0.1.0+abc", built_at: "2026-12-20T00:00:00.000Z", build_time: 1_700_000_000 }));
    writeFileSync(`${dir}/m2.json`, JSON.stringify({ version: "0.1.0+abc", built_at: "2026-12-20T00:00:00.000Z" }));
    expect(await readRelease(`${dir}/m1.json`, `${dir}/skill.md`)).toEqual({ version: "0.1.0+abc", buildTime: 1_700_000_000, skillHash: skillHash("# skill\n") });
    expect((await readRelease(`${dir}/m2.json`, `${dir}/skill.md`)).buildTime).toBe(Date.parse("2026-12-20T00:00:00.000Z") / 1000);
    // From source with no manifest: nothing to name but the skill.
    expect(await readRelease(`${dir}/none.json`, `${dir}/skill.md`)).toEqual({ version: null, buildTime: null, skillHash: skillHash("# skill\n") });
    expect(releaseHeaders({ version: null, buildTime: null, skillHash: null })).toEqual({});
  });
});

describe("server headers", () => {
  let env: TestEnv;
  let app: ReturnType<typeof buildApp>;
  const release: ServerRelease = { version: "0.1.0+srv", buildTime: 1_700_000_000, skillHash: "0123456789abcdef" };
  beforeAll(async () => {
    process.env["MUE_LOG"] = "0";
    env = await testEnv();
    app = buildApp(env.ctx, { release: async () => release });
  });
  afterAll(() => env.close());
  const expectNamed = (res: Response) => {
    expect(res.headers.get("x-mue-version")).toBe("0.1.0+srv");
    expect(res.headers.get("x-mue-build-time")).toBe("1700000000");
    expect(res.headers.get("x-mue-skill-hash")).toBe("0123456789abcdef");
  };
  test("every /v1 answer names the release: success, refusal and an unknown route alike; other paths do not", async () => {
    expectNamed(await app.fetch(new Request("http://test/v1/me")));
    expect((await app.fetch(new Request("http://test/v1/me"))).status).toBe(401);
    const unknown = await app.fetch(new Request("http://test/v1/no-such-route"));
    expect(unknown.status).toBe(404);
    expectNamed(unknown);
    expect((await app.fetch(new Request("http://test/install/SKILL.md"))).headers.get("x-mue-version")).toBeNull();
  });
  test("host.hello recommends the version and its build time", async () => {
    const t = await issueTicket(env.ctx, "host", env.snap.byHandle.get("claude")!, null);
    const enrol = await app.fetch(new Request("http://test/v1/host/enrol", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticket: t }) }));
    const token = ((await enrol.json()) as { token: string }).token;
    const res = await app.fetch(new Request("http://test/v1/host/hello", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ version: "0.1.0+old" }) }));
    expect(res.status).toBe(200);
    expectNamed(res);
    const hello = (await res.json()) as Record<string, unknown>;
    expect(hello["recommended_version"]).toBe("0.1.0+srv");
    expect(hello["recommended_build_time"]).toBe(1_700_000_000);
  });
});

describe("the CLI against a newer server", () => {
  const root = mkdtempSync(`${tmpdir()}/mue-cli-notice-`);
  const state = { version: "0.1.0+new", buildTime: 100 * DAY, skill: "# Mue skill v1\n", manifest: "0.1.0+old", meAuth: [] as (string | null)[] };
  let server: ReturnType<typeof Bun.serve>;
  let url: string;
  const named = () => ({ "x-mue-version": state.version, "x-mue-build-time": String(state.buildTime), "x-mue-skill-hash": skillHash(state.skill) });
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/v1/me") state.meAuth.push(req.headers.get("authorization"));
        if (path === "/v1/me") return Response.json({ member: { handle: "ada", kind: "human" }, role: "member", installation: "test", config: { number: 1 } }, { headers: named() });
        if (path === "/v1/channels") return Response.json({ channels: [] }, { headers: named() });
        if (path.startsWith("/v1/")) return Response.json({ code: "not_found", title: "no such route" }, { status: 404, headers: named() });
        if (path === "/skill/SKILL.md") return new Response(state.skill);
        if (path === "/cli/manifest.json") return Response.json({ version: state.manifest, files: [] });
        return new Response("nope", { status: 404 });
      },
    });
    url = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  });
  /** `mue` built as 0.1.0+old from 90 days in, against the fake server. */
  const mue = async (args: string[], o: { configDir: string; env?: Record<string, string> }) => {
    const env: Record<string, string> = { ...(process.env as Record<string, string>), MUE_SERVER: url, MUE_CONFIG_DIR: o.configDir, MUE_TOKEN: "tok", ...o.env };
    // No enrolled host: a bare `mue upgrade` would take its server and write that release over the bun running this.
    env["MUE_HOST_HOME"] = `${root}/no-host`;
    for (const k of ["MUE_CLAIM_TOKEN_FILE", "MUE_LEAD_WAKE", "MUE_NO_UPDATE_NOTICE", "MUE_TELEMETRY_DSN"]) if (!o.env?.[k]) delete env[k];
    // Async: the fake server answers from this process.
    const p = Bun.spawn(["bun", "--define", 'MUE_VERSION="0.1.0+old"', "--define", `MUE_BUILD_TIME=${90 * DAY}`, `${import.meta.dir}/../src/cli/main.ts`, ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, stdout, stderr };
  };
  /** A second Mue server, with its own skill; `seen` records the credentials each request carried. */
  const otherServer = (skill: string) => {
    const seen: { path: string; authorization: string | null; wake: string | null }[] = [];
    const other = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        seen.push({ path, authorization: req.headers.get("authorization"), wake: req.headers.get("mue-lead-wake") });
        if (path === "/skill/SKILL.md") return new Response(skill);
        return Response.json({ code: "unauthenticated", title: "log in" }, { status: 401, headers: { "x-mue-version": "0.1.0+other", "x-mue-build-time": String(100 * DAY) } });
      },
    });
    return { other, seen };
  };
  const fresh = (name: string) => {
    const d = `${root}/${name}`;
    mkdirSync(d, { recursive: true });
    return d;
  };

  test("--json stdout stays clean; the notice is on stderr, once per 6 hours for routine verbs, always on whoami", async () => {
    const configDir = fresh("throttle");
    const first = await mue(["channels", "--json"], { configDir });
    expect(first.code).toBe(0);
    expect(JSON.parse(first.stdout)).toEqual({ channels: [] });
    expect(first.stderr).toContain("mue: this CLI (0.1.0+old, built 1970-04-01) is 10 days behind the server's 0.1.0+new");
    expect(first.stderr).toContain(`mue upgrade --server ${url}`);
    const second = await mue(["channels", "--json"], { configDir });
    expect(second.stderr).toBe("");
    const who = await mue(["whoami", "--json"], { configDir });
    expect(JSON.parse(who.stdout).member.handle).toBe("ada");
    expect(who.stderr).toContain("10 days behind");
    expect(existsSync(`${configDir}/update-check.json`)).toBe(true);
  }, 60_000);

  test("mue version prints the version alone on stdout and the notice on stderr, asking without the saved token", async () => {
    state.meAuth = [];
    const r = await mue(["version"], { configDir: fresh("version") });
    expect(r.stdout).toBe("0.1.0+old\n");
    expect(r.stderr).toContain("10 days behind");
    expect(state.meAuth).toEqual([null]);
  }, 60_000);

  test("a 404 a commit apart is a plain 404, in a claim too; from a CLI behind it names the upgrade at once", async () => {
    const configDir = fresh("mismatch");
    const tokenFile = `${root}/claim-token-404`;
    writeFileSync(tokenFile, "claim-tok");
    state.buildTime = 91 * DAY;
    try {
      for (const env of [{}, { MUE_CLAIM_TOKEN_FILE: tokenFile }]) {
        const r = await mue(["thread", "th_missing"], { configDir, env });
        expect(r.code).toBe(5);
        expect(r.stderr).toBe("not_found: no such route\n");
      }
    } finally {
      state.buildTime = 100 * DAY;
    }
    const seen = await mue(["channels", "--json"], { configDir }); // the routine notice, now throttled
    expect(seen.stderr).toContain("10 days behind");
    const r = await mue(["thread", "th_missing"], { configDir });
    expect(r.code).toBe(5);
    expect(r.stderr).toContain("may be a verb or flag it does not know yet");
  }, 60_000);

  test("an unknown verb asks the server what it runs and says a newer skill may name it", async () => {
    const r = await mue(["frobnicate"], { configDir: fresh("unknown-verb") });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("mue: unknown verb 'frobnicate'");
    expect(r.stderr).toContain(`mue: this CLI is 0.1.0+old, the server 0.1.0+new: if a newer Mue skill named 'frobnicate', run mue upgrade --server ${url}`);
  }, 60_000);

  test("an unknown verb asks --server's server without the saved token or lead wake", async () => {
    const { other, seen } = otherServer("# Other skill\n");
    try {
      const r = await mue(["frobnicate", "--server", other.url.origin], { configDir: fresh("unknown-verb-token"), env: { MUE_LEAD_WAKE: "wake-secret" } });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("the server 0.1.0+other");
      expect(seen).toEqual([{ path: "/v1/me", authorization: null, wake: null }]);
    } finally {
      other.stop(true);
    }
  }, 60_000);

  test("MUE_NO_UPDATE_NOTICE=1 turns the notice off, an unknown verb's extra line too", async () => {
    const off = await mue(["frobnicate"], { configDir: fresh("off-verb"), env: { MUE_NO_UPDATE_NOTICE: "1" } });
    expect(off.code).toBe(2);
    expect(off.stderr).toContain("unknown verb 'frobnicate'");
    expect(off.stderr).not.toContain("newer Mue skill");
    expect((await mue(["whoami", "--json"], { configDir: fresh("off"), env: { MUE_NO_UPDATE_NOTICE: "1" } })).stderr).toBe("");
  }, 60_000);

  test("mue skill: prints (recording nothing), saves and records; a newer server skill is noticed outside a claim; update and upgrade refresh it", async () => {
    const configDir = fresh("skill");
    const out = `${root}/skill-copy/SKILL.md`;
    expect((await mue(["skill"], { configDir })).stdout).toBe("# Mue skill v1\n");
    expect(existsSync(`${configDir}/skill.json`)).toBe(false);
    const saved = await mue(["skill", "--out", out], { configDir });
    expect(saved.code).toBe(0);
    expect(readFileSync(out, "utf8")).toBe("# Mue skill v1\n");
    const recorded = readFileSync(`${configDir}/skill.json`, "utf8");
    const rec = JSON.parse(recorded);
    expect(rec).toMatchObject({ server: url, hash: skillHash("# Mue skill v1\n"), path: out });
    // Printing again, from this server or another, leaves the record (and its path) as it was.
    expect((await mue(["skill"], { configDir })).stdout).toBe("# Mue skill v1\n");
    expect((await mue(["skill", "--server", `${url}/`], { configDir })).stdout).toBe("# Mue skill v1\n");
    expect(readFileSync(`${configDir}/skill.json`, "utf8")).toBe(recorded);
    // The server's skill moves on: noticed (whoami always speaks), but not inside a claim.
    state.skill = "# Mue skill v2\n";
    const who = await mue(["whoami", "--json"], { configDir });
    expect(who.stderr).toContain(`your saved Mue skill (${out}) is behind the server's: refresh it with mue skill update`);
    const tokenFile = `${root}/claim-token`;
    writeFileSync(tokenFile, "claim-tok");
    const inClaim = await mue(["whoami", "--json"], { configDir, env: { MUE_CLAIM_TOKEN_FILE: tokenFile } });
    expect(inClaim.stderr).not.toContain("saved Mue skill");
    expect(inClaim.stderr).toContain("never restart it from a claim");
    // mue skill update refreshes the saved copy; the notice is gone.
    expect((await mue(["skill", "update"], { configDir })).stdout).toBe(`skill updated: ${out}\n`);
    expect(readFileSync(out, "utf8")).toBe("# Mue skill v2\n");
    expect((await mue(["whoami", "--json"], { configDir })).stderr).not.toContain("saved Mue skill");
    // mue upgrade (already current here) refreshes it too.
    state.skill = "# Mue skill v3\n";
    const up = await mue(["upgrade", "--server", url], { configDir });
    expect(up.stdout).toBe(`already 0.1.0+old\nskill refreshed: ${out}\n`);
    expect(readFileSync(out, "utf8")).toBe("# Mue skill v3\n");
    expect(JSON.parse(readFileSync(`${configDir}/skill.json`, "utf8")).hash).toBe(skillHash("# Mue skill v3\n"));
  }, 60_000);

  test("a copy saved from another server stays that server's: update and upgrade refresh it from there; update --server moves it", async () => {
    const configDir = fresh("skill-other");
    const out = `${root}/skill-other-copy/SKILL.md`;
    const { other } = otherServer("# Other skill\n");
    const from = other.url.origin;
    const record = () => JSON.parse(readFileSync(`${configDir}/skill.json`, "utf8"));
    try {
      expect((await mue(["skill", "--out", out, "--server", from], { configDir })).code).toBe(0);
      // The configured server (MUE_SERVER) is `url`, with another skill.
      for (const args of [["skill", "update"], ["upgrade"], ["upgrade", "--server", url]]) {
        writeFileSync(out, "old copy\n");
        expect((await mue(args, { configDir })).stdout).toBe(args[0] === "upgrade" ? `already 0.1.0+old\nskill refreshed: ${out}\n` : `skill updated: ${out}\n`);
        expect(readFileSync(out, "utf8")).toBe("# Other skill\n");
        expect(record()).toMatchObject({ server: from, hash: skillHash("# Other skill\n") });
      }
      expect((await mue(["skill", "update", "--server", url], { configDir })).code).toBe(0);
      expect(readFileSync(out, "utf8")).toBe(state.skill);
      expect(record().server).toBe(url);
    } finally {
      other.stop(true);
    }
  }, 60_000);

  test("mue upgrade with no saved skill says where the skill is; mue skill update with none says how to save one", async () => {
    const configDir = fresh("noskill");
    expect((await mue(["upgrade", "--server", url], { configDir })).stdout).toBe(`already 0.1.0+old\nskill: ${url}/skill/SKILL.md (save a copy that upgrades refresh: mue skill --out <path>)\n`);
    const r = await mue(["skill", "update"], { configDir });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("no saved skill to update");
  }, 60_000);
});
