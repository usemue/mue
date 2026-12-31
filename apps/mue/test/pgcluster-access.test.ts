// Only its OS user reaches the bundled cluster: the short test of it, for `bun run check`. The rest are in
// pgcluster.test.ts, in the slow lane.
import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { osUser, startCluster } from "../src/server/pgcluster.ts";
import { HBA, mode, psql } from "./support/pgcluster.ts";

test("a cluster is its OS user's alone, new or left open by an older Mue: 0700 folders, a password for any other role", async () => {
  const dir = mkdtempSync(`${tmpdir()}/mue-pgcluster-`);
  chmodSync(dir, 0o755);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const { socketDir, stop } = await startCluster(dir, port, { throwaway: true });
  const plain = () => psql(socketDir, port, "plain", "select 1").ok;
  const until = async (open: boolean) => {
    for (let i = 0; i < 100 && plain() !== open; i++) await Bun.sleep(20); // a reload is asynchronous
    expect(plain()).toBe(open);
  };
  const closed = () => expect([mode(dir), mode(socketDir), readFileSync(`${dir}/data/pg_hba.conf`, "utf8")]).toEqual(["700", "700", HBA]);
  try {
    closed();
    expect(psql(socketDir, port, osUser(), "create role plain login").ok).toBe(true);
    expect(plain()).toBe(false);
    // As an older Mue left it, still running.
    writeFileSync(`${dir}/data/pg_hba.conf`, "local all all trust\n");
    for (const d of [dir, socketDir]) chmodSync(d, 0o755);
    expect(psql(socketDir, port, osUser(), "select pg_reload_conf()").ok).toBe(true);
    await until(true);
    await startCluster(dir, port, { throwaway: true });
    closed();
    await until(false);
  } finally {
    await stop();
    Bun.spawnSync(["rm", "-rf", dir]);
  }
}, 30_000);
