// What the tests of the bundled cluster share.
import { statSync } from "node:fs";
import { osUser } from "../../src/server/pgcluster.ts";

export const HBA = `local all "${osUser()}" peer\nlocal all all scram-sha-256\n`;
export const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
export const psql = (sock: string, port: number, user: string, query: string) => {
  const p = Bun.spawnSync(["psql", "-w", "-X", "-h", sock, "-p", String(port), "-U", user, "-d", "postgres", "-Atc", query], { env: { PATH: process.env["PATH"] ?? "" } });
  return { ok: p.exitCode === 0, out: p.stdout.toString().trim() };
};
