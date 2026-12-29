// What this server runs, named on every /v1 response (X-Mue-Version, X-Mue-Build-Time, X-Mue-Skill-Hash) and in
// host.hello, so a CLI or wrapper can tell how far behind it is (src/cli/update-notice.ts). Read from disk at most once
// a minute: no database query, and a deploy that replaces the manifest or the skill shows within a minute.
import { sha256 } from "../domain/ids.ts";
import { BUILD_TIME, VERSION } from "../version.ts";

export interface ServerRelease {
  version: string | null;
  /** The release's commit time (Unix seconds). */
  buildTime: number | null;
  /** The operating skill's (`/skill/SKILL.md`) short hash: the first 16 hex characters of its SHA-256. */
  skillHash: string | null;
}

export const MANIFEST_FILE = new URL("../../dist/cli/manifest.json", import.meta.url).pathname;
export const SKILL_FILE = new URL("../../skill/SKILL.md", import.meta.url).pathname;

/** The manifest's `build_time` (the commit's time), else its `built_at`; the compiled-in values when there is none. */
export async function readRelease(manifest = MANIFEST_FILE, skill = SKILL_FILE): Promise<ServerRelease> {
  const m = Bun.file(manifest);
  const j = (await m.exists()) ? ((await m.json().catch(() => null)) as { version?: unknown; build_time?: unknown; built_at?: unknown } | null) : null;
  const at = typeof j?.built_at === "string" ? Math.floor(Date.parse(j.built_at) / 1000) : NaN;
  const version = typeof j?.version === "string" ? j.version : VERSION !== "dev" ? VERSION : null;
  const buildTime = typeof j?.build_time === "number" ? j.build_time : Number.isFinite(at) ? at : j ? null : BUILD_TIME;
  const s = Bun.file(skill);
  return { version, buildTime, skillHash: (await s.exists()) ? sha256(await s.text()).slice(0, 16) : null };
}

/** readRelease, cached for a minute. */
export function releaseCache(read: () => Promise<ServerRelease> = () => readRelease(), ttlMs = 60_000): () => Promise<ServerRelease> {
  let held: { at: number; v: Promise<ServerRelease> } | null = null;
  return () => {
    if (!held || Date.now() - held.at > ttlMs) held = { at: Date.now(), v: read().catch(() => ({ version: null, buildTime: null, skillHash: null })) };
    return held.v;
  };
}

/** The response headers for a release: only what it names. */
export function releaseHeaders(r: ServerRelease): Record<string, string> {
  return {
    ...(r.version ? { "x-mue-version": r.version } : {}),
    ...(r.buildTime !== null ? { "x-mue-build-time": String(r.buildTime) } : {}),
    ...(r.skillHash ? { "x-mue-skill-hash": r.skillHash } : {}),
  };
}
