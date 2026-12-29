// `admin backup` (docs/self-hosting.md, "Backup and restore"; ADR 0011): a restore from the backup alone serves the
// files posted before it, when the store is a local folder; with S3 the backup says the files stay in
// the bucket.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { createSession } from "../src/server/auth.ts";
import { backup } from "../src/server/backup.ts";
import { workspace } from "../src/server/content.ts";
import { makeCtx } from "../src/server/context.ts";
import { connect, type Sql } from "../src/server/db.ts";
import { buildApp } from "../src/server/http.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let pg: { host: string; port: number; database: string };
const dirs: string[] = [];
const restored: Sql[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(`${tmpdir()}/${p}`);
  dirs.push(d);
  return d;
};
const run = (cmd: string[]) => {
  const p = Bun.spawnSync(cmd, { stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`${cmd[0]}: ${p.stderr.toString()}`);
};

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  const o = env.sql.options as unknown as { host: string[]; port: number[]; database: string };
  pg = { host: o.host[0]!, port: o.port[0]!, database: o.database };
  // A running server has its Git repos (repos/workspace, repos/config): the backup archives them.
  await workspace(env.ctx);
});
afterAll(async () => {
  for (const s of restored) await s.end();
  await env.close();
  Bun.spawnSync(["rm", "-rf", ...dirs]);
});

describe("admin backup", () => {
  test("a posted file survives backup and restore into a fresh home", async () => {
    const app = buildApp(env.ctx);
    const token = await createSession(env.ctx, env.actor("ada").memberId, "cli");
    const bytes = new Uint8Array(Array.from({ length: 4096 }, (_, i) => (i * 31) % 256));
    const up = await app.fetch(new Request("http://test/v1/files?channel=general", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream", "x-file-name": "notes.bin", "x-file-type": "application/octet-stream" },
      body: bytes,
    }));
    expect(up.status).toBe(200);
    const fid = ((await up.json()) as { id: string }).id;
    const posted = await app.fetch(new Request("http://test/v1/channels/general/threads", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Before the backup", body: "Attached", files: [fid] }),
    }));
    expect(posted.status).toBe(200);

    const dest = tmp("mue-backup-");
    const out = backup(env.ctx.dataDir, dest, ["-h", pg.host, "-p", String(pg.port), pg.database], undefined);
    expect(out).toContain("uploads.tar.gz");
    expect(existsSync(`${dest}/uploads.tar.gz`)).toBe(true);

    // docs/self-hosting.md, "Backup and restore", into a fresh home and an empty database.
    const home = tmp("mue-restored-");
    const db = `${pg.database}_restored`;
    await env.sql.unsafe(`create database "${db}"`);
    run(["pg_restore", "--clean", "--if-exists", "-d", db, "-h", pg.host, "-p", String(pg.port), `${dest}/mue.dump`]);
    run(["tar", "-C", home, "-xzf", `${dest}/repos.tar.gz`]);
    run(["tar", "-C", home, "-xzf", `${dest}/uploads.tar.gz`]);
    const sql = connect({ host: pg.host, port: pg.port, database: db, max: 4 });
    restored.push(sql);
    const app2 = buildApp(makeCtx(sql, home, "http://test"));
    const res = await app2.fetch(new Request(`http://test/v1/files/${fid}`, { headers: { authorization: `Bearer ${token}` } }));
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
  });

  test("with an S3 store the backup says the files stay in the bucket", () => {
    const dest = tmp("mue-backup-s3-");
    const out = backup(env.ctx.dataDir, dest, ["-h", pg.host, "-p", String(pg.port), pg.database], "s3://mue-uploads/files");
    expect(out).toContain("live in the bucket (s3://mue-uploads/files) and are not in this backup");
    expect(existsSync(`${dest}/uploads.tar.gz`)).toBe(false);
  });

  test("a backup whose repos could not be archived fails instead of reporting success", () => {
    const dest = tmp("mue-backup-norepos-");
    // A home with no repos/ folder: tar exits non-zero.
    expect(() => backup(tmp("mue-home-empty-"), dest, ["-h", pg.host, "-p", String(pg.port), pg.database], "s3://mue-uploads/files")).toThrow(/^tar repos: /);
  });
});
