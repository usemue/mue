// Stale CLI and skill notices: the server names its release on every /v1 response (X-Mue-Version, X-Mue-Build-Time,
// X-Mue-Skill-Hash); a CLI or wrapper well behind it says so on stderr, with the command that fixes it. `mue skill`
// saves the server's operating skill and remembers where, so a later notice (and `mue upgrade`) can refresh that copy.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** A build this much older than the server's is behind, whatever its version says. */
export const STALE_SECONDS = 7 * 86400;
/** Routine notices: at most one per server in this window (`mue version`, `whoami` and a 400/404 from a CLI behind always). */
export const NOTICE_EVERY_MS = 6 * 3600_000;

/** What a server says it runs; each part null when it does not say (a dev server, an older server). */
export interface Release {
  version: string | null;
  buildTime: number | null;
  skillHash: string | null;
}

/** A build of `mue`: its version and its commit's time (null from source). */
export interface Build {
  version: string;
  buildTime: number | null;
}

/** A saved copy of the operating skill (`mue skill --out`), as `skill.json` records it. */
export interface SkillState {
  server: string;
  hash: string;
  path: string;
  updated_at: string;
}

/** The skill's short hash, as X-Mue-Skill-Hash carries it: the first 16 hex characters of its SHA-256. */
export const skillHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

export function releaseFromHeaders(h: Headers): Release | null {
  const version = h.get("x-mue-version");
  const time = Number(h.get("x-mue-build-time"));
  const hash = h.get("x-mue-skill-hash");
  if (!version && !hash) return null;
  return { version: version || null, buildTime: Number.isFinite(time) && time > 0 ? time : null, skillHash: hash || null };
}

const majorMinor = (v: string) => {
  const m = /^(\d+)\.(\d+)/.exec(v);
  return m ? [Number(m[1]), Number(m[2])] as const : null;
};

/**
 * How far `mine` is behind the server: null when it is not (the same version, a dev build, a server that does not
 * say, or one less than 7 days and no major.minor ahead). `days` is null when either side has no build time.
 */
export function behind(mine: Build, server: Pick<Release, "version" | "buildTime">): { days: number | null } | null {
  if (mine.version === "dev" || !server.version || server.version === mine.version) return null;
  const a = majorMinor(mine.version);
  const b = majorMinor(server.version);
  const newer = !!a && !!b && (b[0] > a[0] || (b[0] === a[0] && b[1] > a[1]));
  const seconds = server.buildTime !== null && mine.buildTime !== null ? server.buildTime - mine.buildTime : null;
  if (!newer && (seconds === null || seconds < STALE_SECONDS)) return null;
  return { days: seconds === null ? null : Math.floor(seconds / 86400) };
}

const builtOn = (t: number | null) => (t === null ? "" : `, built ${new Date(t * 1000).toISOString().slice(0, 10)}`);

/** The notice's lines (none when all is current); `urgent` ones skip the 6-hour throttle. */
export function noticeLines(o: { server: string; mine: Build; release: Release; status?: number; inClaim: boolean; skill: SkillState | null }): { lines: string[]; urgent: boolean } {
  const { server, mine, release } = o;
  const lines: string[] = [];
  const late = behind(mine, release);
  // A 400 or 404 from a server this CLI is behind: maybe a verb or flag it does not know yet. Only when it is behind:
  // a CLI a commit apart (a wrapper's, for hours after each deploy) gets ordinary not-founds, not an urgent upgrade.
  const urgent = (o.status === 400 || o.status === 404) && !!late;
  const fix = o.inClaim
    ? "tell the owner of the wrapper running this claim, never restart it from a claim"
    : `upgrade: mue upgrade --server ${server}, then restart running wrappers (systemctl --user restart "mue-host*")`;
  if (late) {
    const why = urgent ? ": the error above may be a verb or flag it does not know yet" : "";
    lines.push(`mue: this CLI (${mine.version}${builtOn(mine.buildTime)}) is ${late.days !== null ? `${late.days} days` : "a release"} behind the server's ${release.version}${builtOn(release.buildTime)} at ${server}${why}. ${fix}`);
  }
  if (!o.inClaim && o.skill && o.skill.server === server && release.skillHash && o.skill.hash !== release.skillHash) {
    lines.push(`mue: your saved Mue skill (${o.skill.path}) is behind the server's: refresh it with mue skill update (or read ${server}/skill/SKILL.md)`);
  }
  return { lines, urgent };
}

/**
 * For a verb this CLI does not know, when the server runs another version: a newer skill may name verbs this build
 * lacks. Null when the versions match, when the server's build is the older one (an upgrade would be a downgrade), or
 * when this is a dev build or the server did not say.
 */
export function unknownVerbHint(o: { verb: string; server: string; mine: Build; release: Pick<Release, "version" | "buildTime"> | null; inClaim: boolean }): string | null {
  const v = o.release?.version;
  if (o.mine.version === "dev" || !v || v === o.mine.version) return null;
  const theirs = o.release?.buildTime ?? null;
  if (theirs !== null && o.mine.buildTime !== null && theirs < o.mine.buildTime) return null;
  const fix = o.inClaim ? "tell the owner of the wrapper running this claim (never restart it from a claim)" : `run mue upgrade --server ${o.server}`;
  return `this CLI is ${o.mine.version}, the server ${v}: if a newer Mue skill named '${o.verb}', ${fix}`;
}

export const skillStateFile = (configDir: string) => `${configDir}/skill.json`;
const throttleFile = (configDir: string) => `${configDir}/update-check.json`;

export function readSkillState(configDir: string): SkillState | null {
  try {
    return JSON.parse(readFileSync(skillStateFile(configDir), "utf8")) as SkillState;
  } catch {
    return null;
  }
}

function writeJson(file: string, v: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(v, null, 2), { mode: 0o600 });
}

/** MUE_NO_UPDATE_NOTICE=1: no notice, and no extra line on an unknown verb. */
export const noticesOff = () => process.env["MUE_NO_UPDATE_NOTICE"] === "1";

/**
 * Print the notice on stderr (never stdout: `--json` and pipes stay clean), at most once per server in 6 hours unless
 * `force` (or the notice is urgent). Off with MUE_NO_UPDATE_NOTICE=1. Best-effort: a failure to read or write the
 * throttle file never stops the CLI.
 */
export function printNotice(o: Parameters<typeof noticeLines>[0] & { configDir: string; force: boolean; now?: number; write?: (s: string) => void }): string[] {
  if (noticesOff()) return [];
  const { lines, urgent } = noticeLines(o);
  if (!lines.length) return [];
  const now = o.now ?? Date.now();
  let seen: Record<string, number> = {};
  try {
    seen = JSON.parse(readFileSync(throttleFile(o.configDir), "utf8")) as Record<string, number>;
  } catch {}
  if (!o.force && !urgent && now - (seen[o.server] ?? 0) < NOTICE_EVERY_MS) return [];
  for (const l of lines) (o.write ?? ((s) => process.stderr.write(`${s}\n`)))(l);
  try {
    writeJson(throttleFile(o.configDir), { ...seen, [o.server]: now });
  } catch {}
  return lines;
}

/** The server's operating skill (`/skill/SKILL.md`). */
export async function fetchSkill(server: string): Promise<string> {
  const res = await fetch(new URL("/skill/SKILL.md", server), { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`no skill on ${server} (HTTP ${res.status})`);
  return res.text();
}

/** Fetch the skill, write it to `out` (atomically) and record what was saved. Printing it (`fetchSkill`) records nothing. */
export async function saveSkill(configDir: string, server: string, out: string): Promise<{ path: string; hash: string }> {
  const text = await fetchSkill(server);
  const hash = skillHash(text);
  const path = resolve(out);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.mue-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
  writeJson(skillStateFile(configDir), { server, hash, path, updated_at: new Date().toISOString() } satisfies SkillState);
  return { path, hash };
}

/**
 * Refresh the saved copy (`mue skill update`, and after `mue upgrade`); null when none was saved. From the server it was
 * saved from, else `fallback`: only an explicit `server` moves a copy to another one.
 */
export async function refreshSavedSkill(configDir: string, fallback: string, server?: string): Promise<{ path: string; changed: boolean } | null> {
  const prev = readSkillState(configDir);
  if (!prev?.path) return null;
  const before = existsSync(prev.path) ? skillHash(readFileSync(prev.path, "utf8")) : null;
  const r = await saveSkill(configDir, server ?? prev.server ?? fallback, prev.path);
  return { path: r.path, changed: before !== r.hash };
}

/**
 * A wrapper well behind its server (busy, so it never upgraded itself when idle, or a manual `mue host run`): one line
 * for its log and the top of each claim it starts. Null when it is not behind.
 */
export function wrapperNote(mine: Build, release: Pick<Release, "version" | "buildTime">, server: string): string | null {
  const late = behind(mine, release);
  if (!late) return null;
  return `Note: the Mue wrapper running this is ${mine.version}${builtOn(mine.buildTime)}, ${late.days !== null ? `${late.days} days` : "a release"} behind the server's ${release.version}${builtOn(release.buildTime)}. Its owner should run \`mue upgrade --server ${server}\` and restart it (never from a claim); the skill it hands you is the server's current one.`;
}
