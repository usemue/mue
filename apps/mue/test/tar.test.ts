// The Configuration page's download: a ustar archive the system tar extracts to the files config.export returned.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tarball } from "../src/web/tar.ts";

const dir = mkdtempSync(join(tmpdir(), "mue-tar-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("tar extracts every file under its folder, byte for byte, long paths and non-ASCII included", () => {
  const long = `channels/${"deep/".repeat(25)}channel.yaml`;
  const files = {
    "ops/installation.yaml": "name: Mue\n",
    "channels/mue/channel.yaml": "schema: 1\ntitle: Café ✓\n",
    "people/teams.yaml": "",
    [long]: "x".repeat(1500),
  };
  writeFileSync(join(dir, "out.tar"), tarball("mue-config-r7", files, 1_700_000_000));
  const run = Bun.spawnSync(["tar", "-xf", "out.tar"], { cwd: dir });
  expect(run.stderr.toString()).toBe("");
  for (const [p, text] of Object.entries(files)) expect(readFileSync(join(dir, "mue-config-r7", p), "utf8")).toBe(text);
  const list = Bun.spawnSync(["tar", "-tf", "out.tar"], { cwd: dir }).stdout.toString().trim().split("\n");
  expect(list).toEqual(Object.keys(files).sort().map((p) => `mue-config-r7/${p}`));
});

test("a path too long for a ustar header gets a PAX header, so tar extracts it whole", () => {
  const files = {
    [`ops/${"x".repeat(120)}.md`]: "one long file name\n",
    [`${"deep/".repeat(60)}end.yaml`]: "a path over 255 bytes\n",
    [`channels/${"é".repeat(70)}/${"ü".repeat(60)}.yaml`]: "Unicode ✓\n",
    "ops/short.yaml": "short: true\n",
  };
  const out = join(dir, "pax");
  mkdirSync(out);
  writeFileSync(join(out, "out.tar"), tarball("mue-config-r9", files, 1_700_000_000));
  const run = Bun.spawnSync(["tar", "-xf", "out.tar"], { cwd: out });
  expect(run.stderr.toString()).toBe("");
  for (const [p, text] of Object.entries(files)) expect(readFileSync(join(out, "mue-config-r9", p), "utf8")).toBe(text);
  const list = Bun.spawnSync(["tar", "-tf", "out.tar"], { cwd: out }).stdout.toString().trim().split("\n");
  expect(list).toEqual(Object.keys(files).sort().map((p) => `mue-config-r9/${p}`));
});

test("a PAX record's length counts its own digits", () => {
  // " path=" + 990-byte path + "\n" is 997 bytes: 3 digits would make 1000, so the count needs 4 and says 1001.
  const bytes = tarball("f", { ["a".repeat(988)]: "" });
  const records = [...new TextDecoder().decode(bytes).matchAll(/(\d+) path=([^\n]*)\n/g)];
  expect(records.map((m) => [Number(m[1]), m[2]])).toEqual([[1001, `f/${"a".repeat(988)}`]]);
  expect(records.every((m) => Number(m[1]) === new TextEncoder().encode(m[0]).length)).toBe(true);
});
