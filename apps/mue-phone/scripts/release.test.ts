// What guards the release key and what gets published, without Android: `build-apks.sh --release`'s first refusals, and
// the README's "make the key" blocks run twice. The root check runs this folder.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PHONE = join(import.meta.dir, "..");
const root = mkdtempSync(join(tmpdir(), "mue-release-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const run = (cmd: string[], env: Record<string, string>) => {
  const p = Bun.spawnSync(cmd, { env: { PATH: process.env["PATH"]!, HOME: root, ...env }, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};
const build = (args: string[], env: Record<string, string> = {}) => run(["sh", join(PHONE, "scripts/build-apks.sh"), ...args], env);

test("--release has no default key folder; a build without it still has one", () => {
  const r = build(["--release", join(root, "none")]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("MUE_PHONE_RELEASE_KEY_DIR");
  expect(existsSync(join(root, "none"))).toBe(false);
  expect(build([join(root, "debug")]).err).toContain("no toolchain in");
});

test("--release refuses a folder that holds an earlier release; a build without it does not", () => {
  const out = join(root, "out");
  mkdirSync(out);
  writeFileSync(join(out, "mue-walk-00000000.apk"), "old");
  const r = build(["--release", out], { MUE_PHONE_RELEASE_KEY_DIR: root });
  expect(r.code).toBe(1);
  expect(r.err).toContain("is not empty");
  expect(readdirSync(out)).toEqual(["mue-walk-00000000.apk"]);
  expect(build([out]).err).toContain("no toolchain in");
  expect(build(["--release", join(root, "new")], { MUE_PHONE_RELEASE_KEY_DIR: root }).err).toContain("no toolchain in");
});

const blocks = [...readFileSync(join(PHONE, "README.md"), "utf8").matchAll(/```sh\n((?:(?!```)[\s\S])*?-genkeypair[\s\S]*?)```/g)].map((m) => m[1]!);
test("the README makes two keys", () => expect(blocks).toHaveLength(2));

for (const [i, name] of ["debug", "release"].entries()) {
  test.skipIf(!Bun.which("keytool"))(`the README's ${name} key block, run again, changes nothing and leaves the shell open`, () => {
    const dir = join(root, `.config/mue-phone/${name}-key`);
    const files = () => ["password", `mue-phone-${name}.p12`].map((f) => readFileSync(join(dir, f), "hex"));
    expect(run(["bash", "-c", blocks[i]!], {}).code).toBe(0);
    const made = files();
    const again = run(["bash", "-c", `${blocks[i]}\necho still open`], {});
    expect(files()).toEqual(made);
    expect(again.err).toContain("nothing changed");
    expect(again.out).toContain("still open");
    const list = run(["keytool", "-list", "-keystore", join(dir, `mue-phone-${name}.p12`), "-storepass:file", join(dir, "password")], {});
    expect(list.out).toContain("PrivateKeyEntry");
  }, 60_000);
}
