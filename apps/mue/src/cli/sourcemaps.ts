// Provenance: `mue telemetry sourcemaps upload`'s directory walker (ADR 0018 "P3"). It pairs each minified script with
// its map by the ECMA-426 Source Map v3 conventions (`//# sourceMappingURL=` at the file's end, else `<file>.map`), and
// reads the Debug ID the way Bun 1.3 and rolldown / Vite 8 write it (`//# debugId=` in the file, `"debugId"` in the
// map), as the MIT `@sentry/core` reads it; a file with neither gets a UUID from its SHA-256. Nothing is decoded or
// checked here: the server checks the map's v3 shape and caps on upload (`validateMap`) and decodes it only at
// symbolication, reading what `@jridgewell/trace-mapping` (MIT) reads. No `sentry-cli`, Sentry server/Relay, Bugsink or
// PostHog `ee/` source was read (A12).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { derivedDebugId, jsDebugId, normalizeDebugId, sha256Hex } from "../telemetry/sourcemap.ts";

/**
 * How to upload so events resolve (ADR 0018 "P4"), for the CLI's hints: a bare file name matches only a file served at
 * the root (the one name rule, P3-65), and a `.map` deployed beside a bundle is applied by the runtime (Bun), not by Mue.
 */
export const UPLOAD_HINT = [
  "Upload, then deploy without the .map files: a runtime that finds a .map beside the bundle (Bun) maps frames itself, so Mue gets minified names, no context, and a second issue.",
  "A bare file name (main.js, index-ab12.js) matches only a file served at the site's root: for bundles served under a prefix (/static/), run the upload from the served directory's parent so names carry the directory, or ship Debug IDs.",
];

export interface Artifact {
  /** The minified file's path relative to the upload directory, with `/`. */
  name: string;
  debugId: string;
  /** Where the ID came from: the file's comment, the map, or derived from the file's bytes. */
  idFrom: "file" | "map" | "derived";
  minSha256: string;
  map: string;
  mapPath: string;
}

const SCRIPT = /\.(m?js|cjs)$/;

/** Every script under `dir` (node_modules skipped), sorted. */
function scripts(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name.startsWith(".")) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && SCRIPT.test(e.name)) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

/** The map a script names at its end (a relative path; `data:` URLs and absolute URLs are not files), else `<file>.map`. */
function mapFor(file: string, js: string): string | null {
  const m = [...js.slice(-4096).matchAll(/\/\/[#@] sourceMappingURL=(\S+)\s*$/gm)].at(-1);
  const url = m?.[1];
  if (url && !/^[a-z][a-z0-9+.-]*:/i.test(url) && !url.startsWith("/")) {
    const p = join(dirname(file), decodeURIComponent(url.split(/[?#]/)[0]!));
    if (existsSync(p) && statSync(p).isFile()) return p;
  }
  return existsSync(`${file}.map`) ? `${file}.map` : null;
}

/** The scripts under `dir` that have a map, with their names, Debug IDs and hashes. Scripts without a map are listed apart. */
export async function walkBuild(dir: string): Promise<{ artifacts: Artifact[]; unmapped: string[] }> {
  const artifacts: Artifact[] = [];
  const unmapped: string[] = [];
  for (const file of scripts(dir)) {
    const bytes = readFileSync(file);
    const js = bytes.toString("utf8");
    const name = relative(dir, file).split(sep).join("/");
    const mapPath = mapFor(file, js);
    if (!mapPath) {
      unmapped.push(name);
      continue;
    }
    const map = readFileSync(mapPath, "utf8");
    let mapId: string | null = null;
    try {
      const o = JSON.parse(map) as { debugId?: unknown; debug_id?: unknown };
      mapId = normalizeDebugId(o.debugId ?? o.debug_id);
    } catch {
      // the server answers bad_map
    }
    const fileId = jsDebugId(js);
    // The file's ID is sent; a map naming another one is refused by the server (debug_id_mismatch).
    const debugId = fileId ?? mapId ?? (await derivedDebugId(bytes));
    artifacts.push({ name, debugId, idFrom: fileId ? "file" : mapId ? "map" : "derived", minSha256: await sha256Hex(bytes), map, mapPath: relative(dir, mapPath).split(sep).join("/") });
  }
  return { artifacts, unmapped };
}

/** One upload request's body: gzip JSON. */
export function uploadBody(project: string, release: string, a: Artifact): Uint8Array {
  return Bun.gzipSync(new TextEncoder().encode(JSON.stringify({ project, release, name: a.name, debug_id: a.debugId, min_sha256: a.minSha256, map: a.map })));
}
