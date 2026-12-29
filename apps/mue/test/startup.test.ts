// Startup: the workspace's catch-up costs the same few git processes whatever the number of files, gives the same index
// as reading each file alone, `serve` logs how long each phase took once it listens, and it listens on this machine alone by default.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import * as content from "../src/server/content.ts";
import { makeCtx } from "../src/server/context.ts";
import type { Repo } from "../src/server/git.ts";
import { isLoopback } from "../src/server/http.ts";
import { startupClock } from "../src/server/startup.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let repo: Repo;
beforeAll(async () => {
  env = await testEnv();
  repo = await content.workspace(env.ctx);
});
afterAll(() => env.close());

const commit = (files: Record<string, string | null>, handle = "ada") => repo.write(files, { handle, id: null }, "Raw write");
const git = (...args: string[]) => {
  const p = Bun.spawnSync(["git", "-C", repo.dir, "-c", "user.name=ada", "-c", "user.email=ada@mue", ...args]);
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
};
/** A new server on the same data. */
const restart = () => content.workspace(makeCtx(env.sql, env.ctx.dataDir, "http://test"));
const index = () => env.sql<{ path: string; version: string }[]>`
  select path, doc_id, kind, title, tags, body, document, author, last_rev, updated_at, xmin::text as version from doc_index order by path`;

/** Every file read and dated together is the same as each one alone. */
async function sameAsOneByOne(): Promise<string[]> {
  const head = await repo.head(), paths = await repo.list("");
  const texts = await repo.readMany([...paths, "docs/missing.md"], head);
  const lasts = await repo.lastChanges([...texts.keys()], head);
  for (const path of [...paths, "docs/missing.md"]) expect([path, texts.get(path) ?? null]).toEqual([path, await repo.read(path, head)]);
  for (const path of texts.keys()) expect([path, lasts.get(path)!]).toEqual([path, (await repo.lastChange(path, head))!]);
  return [...texts.keys()];
}

describe("reading the whole repo at once", () => {
  test("texts and last changes are what read and lastChange give, file by file", async () => {
    await commit({
      "docs/odd/empty.md": "", "docs/odd/no-newline.md": "a", "docs/odd/bom.md": "﻿# BOM\n", "docs/odd/crlf.md": "a\r\nb\r\n",
      "docs/odd/é ü 日本.md": "naïve ✓ 🎉\n", 'docs/odd/quote"back\\slash.md': "q\n", "docs/odd/line\nbreak.md": "n\n", "docs/odd/looks like.md": "abc blob 3\nxyz\n",
      "docs/odd/twin-a.md": "same\n", "docs/odd/twin-b.md": "same\n", "docs/odd/back.md": "first\n", "docs/odd/kept.md": "k\n",
    });
    await commit({ "docs/odd/twin-a.md": "changed\n" }, "claude");
    await commit({ "docs/odd/back.md": null });
    await commit({ "docs/odd/back.md": "again\n" }, "claude");
    // Bytes that are not UTF-8, and a path `read` refuses: straight into git, as a sync from outside would leave them.
    await Bun.write(`${repo.dir}/docs/odd/latin1.md`, new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    await Bun.write(`${repo.dir}/docs/.github/hidden.md`, "refused\n");
    git("add", "-A");
    git("commit", "-q", "-m", "Outside Mue");
    const read = await sameAsOneByOne();
    expect(read).toContain("docs/odd/line\nbreak.md");
    expect(read).toContain("docs/odd/latin1.md");
    expect(read).not.toContain("docs/.github/hidden.md");
  });

  test("last changes past a merge are git's own, file by file", async () => {
    git("branch", "side");
    await commit({ "docs/odd/kept.md": "main\n", "docs/odd/twin-b.md": "main\n" });
    git("checkout", "-q", "side");
    await Bun.write(`${repo.dir}/docs/odd/kept.md`, "side\n");
    // The newest commit by date, so a plain walk meets it first; the merge keeps main's text.
    await Bun.sleep(1100);
    git("commit", "-qam", "Side");
    git("checkout", "-q", "main");
    git("merge", "-q", "-s", "ours", "-m", "Merge side", "side");
    git("branch", "-D", "side");
    await sameAsOneByOne();
    await commit({ "docs/odd/after-merge.md": "x\n" });
    await sameAsOneByOne();
  });
});

describe("a restart", () => {
  test("writes only the index rows that differ from HEAD, and leaves them as a rebuild would", async () => {
    await restart();
    const before = await index();
    expect(before.length).toBeGreaterThan(12);
    await restart();
    expect(await index()).toEqual(before);
    // One row lost, one damaged in each column a file decides: both are put right, no other row is written.
    await env.sql`delete from doc_index where path = 'docs/odd/kept.md'`;
    for (const set of [env.sql`title = 'x'`, env.sql`tags = '{x}'`, env.sql`body = 'x'`, env.sql`kind = 'x'`, env.sql`document = 'x'`, env.sql`doc_id = 'x'`, env.sql`author = 'x'`, env.sql`last_rev = 0`, env.sql`updated_at = now()`]) {
      await env.sql`update doc_index set ${set} where path = 'docs/odd/twin-a.md'`;
      await restart();
      const after = await index();
      const row = ({ version: _, ...rest }: (typeof before)[number]) => rest;
      expect(after.map(row)).toEqual(before.map(row));
      const rewritten = after.filter((r, i) => r.version !== before[i]!.version).map((r) => r.path);
      expect(rewritten.filter((p) => !["docs/odd/kept.md", "docs/odd/twin-a.md"].includes(p))).toEqual([]);
    }
  });

  test("leaves out a document whose blob is damaged, and no other document changes", async () => {
    // Long and not compressible, so half its object still holds the whole header.
    const long = Array.from({ length: 2000 }, () => crypto.randomUUID()).join("\n");
    await commit({ "docs/hurt/a.md": "# A\n", "docs/hurt/b.md": `# B\n${long}\n`, "docs/hurt/c.md": "# C\n", "docs/hurt/d.md": "# D\n" });
    await restart();
    const path = "docs/hurt/b.md", head = await repo.head(), before = await index(), texts = await repo.readMany(await repo.list(""), head);
    const oid = Bun.spawnSync(["git", "-C", repo.dir, "rev-parse", `HEAD:${path}`]).stdout.toString().trim();
    const object = `${repo.dir}/.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`, whole = readFileSync(object);
    chmodSync(object, 0o644);
    const damage: Record<string, () => void> = {
      missing: () => rmSync(object), empty: () => writeFileSync(object, ""), "half-written": () => writeFileSync(object, whole.subarray(0, whole.length / 2)),
    };
    for (const [name, hurt] of Object.entries(damage)) {
      hurt();
      await restart();
      expect([name, await repo.head()]).toEqual([name, head]);
      expect([name, [...(await index())]]).toEqual([name, before.filter((r) => r.path !== path)]);
      expect([name, await sameAsOneByOne()]).toEqual([name, [...texts.keys()].filter((p) => p !== path)]);
      writeFileSync(object, whole);
      expect([name, await repo.readMany(texts.keys(), head)]).toEqual([name, texts]);
    }
    await restart();
  });

  test("starts no more git processes for 40 more documents", async () => {
    const processes = async () => {
      const spawn = spyOn(Bun, "spawn");
      try {
        await restart();
        return spawn.mock.calls.length;
      } finally {
        spawn.mockRestore();
      }
    };
    const add = (from: number) => content.writeBatch(env.ctx, env.actor("ada"), {
      files: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`docs/many/d${from + i}.md`, { text: `# Doc ${from + i}\n`, base: null }])),
    });
    await add(0);
    const few = await processes();
    await add(40);
    expect(await processes()).toBe(few);
  });
});

describe("the startup line", () => {
  test("names each phase with its own time, the first since the process started", () => {
    const times = [290.4, 300, 1500.6];
    const clock = startupClock(() => times.shift()!);
    for (const phase of ["load", "db", "workspace"]) clock.done(phase);
    expect(clock.line()).toBe("mue-server started in 1501 ms (load 290, db 10, workspace 1201)");
  });

  test("a real server logs it once it listens", async () => {
    const home = mkdtempSync(`${tmpdir()}/mue-startup-`);
    const server = Bun.spawn(["bun", `${import.meta.dir}/../src/server/main.ts`, "dev", "--owner", "ada"], {
      env: { ...process.env, MUE_HOME: home, MUE_PORT: "0", MUE_HOST: "127.0.0.1", MUE_PG_PORT: "54999", MUE_DATABASE_URL: "" }, stdout: "pipe", stderr: "inherit",
    });
    try {
      let out = "";
      const text = new TextDecoder(), lines = server.stdout.getReader();
      while (!/started in.*\n/.test(out)) {
        const { done, value } = await lines.read();
        if (done) break;
        out += text.decode(value, { stream: true });
      }
      expect(out).toMatch(/^mue-server started in \d+ ms \(load \d+, db \d+, migrate \d+, workspace \d+, tail \d+, app \d+\)$/m);
    } finally {
      server.kill();
      await server.exited;
      Bun.spawnSync(["pg_ctl", "-D", `${home}/pg/data`, "-m", "immediate", "-w", "stop"]);
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("where it listens", () => {
  test("isLoopback: this machine's own addresses only", () => {
    for (const h of ["localhost", "127.0.0.1", "127.3.2.1", "::1", "::ffff:127.0.0.1"]) expect([h, isLoopback(h)]).toEqual([h, true]);
    for (const h of ["0.0.0.0", "::", "192.168.1.2", "10.0.0.1", "example.com"]) expect([h, isLoopback(h)]).toEqual([h, false]);
  });

  test("a server told nothing answers on 127.0.0.1 alone, and its links say localhost", async () => {
    const home = mkdtempSync(`${tmpdir()}/mue-startup-`);
    const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = probe.port;
    probe.stop(true);
    const { MUE_HOST: _h, MUE_PUBLIC_URL: _u, ...rest } = process.env;
    const run = { ...rest, MUE_HOME: home, MUE_PORT: String(port), MUE_PG_PORT: "54998", MUE_DATABASE_URL: "" };
    const main = `${import.meta.dir}/../src/server/main.ts`;
    const server = Bun.spawn(["bun", main, "dev", "--owner", "ada"], { env: run, stdout: "pipe", stderr: "inherit" });
    try {
      let out = "";
      const text = new TextDecoder(), lines = server.stdout.getReader();
      while (!/started in.*\n/.test(out)) {
        const { done, value } = await lines.read();
        if (done) break;
        out += text.decode(value, { stream: true });
      }
      const at = (host: string) => fetch(`http://${host}:${port}/v1/me`).then((r) => r.status, () => 0);
      expect(await at("127.0.0.1")).toBe(401);
      // Every address of the machine reaches a server on 0.0.0.0: another loopback one, and those on its networks.
      const others = Object.values(networkInterfaces()).flatMap((l) => l ?? []).filter((a) => a.family === "IPv4" && !a.internal).map((a) => a.address);
      for (const host of ["127.0.0.2", ...others]) expect([host, await at(host)]).toEqual([host, 0]);
      const link = Bun.spawnSync(["bun", main, "admin", "login-url", "ada"], { env: run }).stdout.toString();
      expect(link).toStartWith(`http://localhost:${port}/login?t=`);
    } finally {
      server.kill();
      await server.exited;
      Bun.spawnSync(["pg_ctl", "-D", `${home}/pg/data`, "-m", "immediate", "-w", "stop"]);
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});
