// Build the `mue` CLI (with the host wrapper) as standalone binaries per platform, plus a manifest
// with versions and SHA-256 checksums that /cli/ serves and `mue upgrade` verifies.
import { mkdirSync, readFileSync, rmSync } from "node:fs";

const root = new URL("..", import.meta.url).pathname;
const pkg = JSON.parse(readFileSync(`${root}/package.json`, "utf8")) as { version: string };
// The version names a commit: built from uncommitted changes, it would publish new code under an old
// version that `mue upgrade` treats as already installed.
if ((await Bun.$`git -C ${root} status --porcelain -- .`.text()).trim()) throw new Error("uncommitted changes in apps/mue: commit before releasing");
const version = `${pkg.version}+${(await Bun.$`git -C ${root} rev-parse --short HEAD`.text()).trim()}`;
// The commit's time, not the wall clock: the same commit always builds the same binaries, and `mue` compares it with the
// server's to tell how far behind it is.
const buildTime = Number((await Bun.$`git -C ${root} show -s --format=%ct HEAD`.text()).trim());
const targets = (process.argv[2]?.split(",") ?? ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64"]);
const out = `${root}/dist/cli`;
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const files: { name: string; target: string; sha256: string; bytes: number }[] = [];
for (const target of targets) {
  const name = `mue-${target}`;
  await Bun.$`${process.execPath} build ${root}/src/cli/main.ts --compile --minify --target=bun-${target} --define MUE_VERSION='"${version}"' --define MUE_BUILD_TIME=${buildTime} --outfile ${out}/${name}`.quiet();
  const bytes = await Bun.file(`${out}/${name}`).bytes();
  const magic = target.startsWith("linux-") ? [0x7f, 0x45, 0x4c, 0x46] : [0xcf, 0xfa, 0xed, 0xfe];
  if (!magic.every((byte, i) => bytes[i] === byte)) throw new Error(`invalid executable for ${target}; retry with a newer Bun compiler`);
  if (target === `${process.platform}-${process.arch}`) {
    const actual = (await Bun.$`${out}/${name} version`.text()).trim();
    if (actual !== version) throw new Error(`${name} reports ${actual}, expected ${version}`);
  }
  files.push({ name, target, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), bytes: bytes.length });
  console.log(`built ${name}`);
}
await Bun.write(`${out}/manifest.json`, JSON.stringify({ version, built_at: new Date().toISOString(), build_time: buildTime, files }, null, 2));
console.log(`manifest ${version}`);
