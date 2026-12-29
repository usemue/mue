// Self-upgrade from a server's /cli/ manifest: download to a unique file beside this
// binary, verify its SHA-256, then rename over the running executable.
import { chmodSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { VERSION } from "../version.ts";

export interface Manifest { version: string; files: { name: string; target: string; sha256: string }[] }

export async function latest(server: string): Promise<Manifest> {
  const res = await fetch(new URL("/cli/manifest.json", server), { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`no release on ${server} (HTTP ${res.status})`);
  return (await res.json()) as Manifest;
}

/** Returns the new version, or null when already current. Throws when running from source. */
export async function upgradeSelf(server: string, force = false): Promise<string | null> {
  const m = await latest(server);
  if (m.version === VERSION && !force) return null;
  if (VERSION === "dev") throw new Error("running from source: upgrade with git pull instead");
  const target = `${process.platform}-${process.arch}`;
  const file = m.files.find((x) => x.target === target);
  if (!file) throw new Error(`no build for ${target} on ${server}`);
  const bytes = new Uint8Array(await (await fetch(new URL(`/cli/${file.name}`, server), { signal: AbortSignal.timeout(300_000) })).arrayBuffer());
  if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== file.sha256) throw new Error("checksum mismatch; not installed");
  const self = process.execPath;
  const dir = mkdtempSync(`${dirname(self)}/.mue-upgrade-`);
  try {
    await Bun.write(`${dir}/mue`, bytes);
    chmodSync(`${dir}/mue`, 0o755);
    renameSync(`${dir}/mue`, self);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return m.version;
}
