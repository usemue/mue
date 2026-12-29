#!/usr/bin/env bun
// B2 bytes: minified + gzip sizes of what a browser bundle pays to report one error. Each entry is `init` +
// `captureException`, built for the browser with tree-shaking:
//   @mue/telemetry (arm A), the same with the scrubber stubbed out (what scrubbing costs), the scrubber module alone,
//   and @sentry/browser.
// Build outputs go under $TMPDIR only. Prints JSON.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const APP = join(import.meta.dir, "..");
const SDK = join(APP, "src/sdk");
const SCRUB = join(APP, "src/telemetry/scrub.ts");
const tmpRoot = process.env["TMPDIR"];
if (!tmpRoot || tmpRoot.startsWith("/tmp")) throw new Error("set TMPDIR to a directory outside /tmp (the tmpfs is small)");
mkdirSync(tmpRoot, { recursive: true });
const dir = mkdtempSync(join(tmpRoot, "telemetry-bundle-"));

// Entries live in $TMPDIR, so @sentry/browser is imported by its resolved path in the app's node_modules.
const DSN = "https://0123456789abcdef0123456789abcdef@gate.example.com/1";
const entries: Record<string, string> = {
  "mue-telemetry": `import { init } from ${JSON.stringify(join(SDK, "telemetry.ts"))};\ninit({ dsn: "${DSN}", release: "r", environment: "e" }).captureException(new Error("x"));\n`,
  "mue-telemetry-no-scrubber": `import { init } from ${JSON.stringify(join(SDK, "telemetry.ts"))};\ninit({ dsn: "${DSN}", release: "r", environment: "e", scrub: false }).captureException(new Error("x"));\n`,
  "scrubber-alone": `import { scrubber } from ${JSON.stringify(SCRUB)};\nconsole.log(scrubber().event);\n`,
  "sentry-browser": `import { init, captureException } from ${JSON.stringify(Bun.resolveSync("@sentry/browser", APP))};\ninit({ dsn: "${DSN}", release: "r", environment: "e" });\ncaptureException(new Error("x"));\n`,
};

/**
 * The no-scrubber variant swaps scrub.ts for a stub, so what remains is the client without the rules. The stub exports
 * every name the client imports from scrub.ts (`normalize.ts` takes `FILTERED` since QF), or the build fails.
 */
const stubScrubber: Bun.BunPlugin = {
  name: "stub-scrubber",
  setup(b) {
    b.onLoad({ filter: /src\/telemetry\/scrub\.ts$/ }, () => ({ loader: "ts", contents: 'export const FILTERED = "[Filtered]";\nexport const scrubber = () => ({ event: (e: unknown) => e });' }));
  },
};

const out: Record<string, { minified: number; gzip: number }> = {};
try {
  for (const [name, code] of Object.entries(entries)) {
    const entry = join(dir, `${name}.ts`);
    writeFileSync(entry, code);
    const r = await Bun.build({
      entrypoints: [entry],
      outdir: join(dir, "out", name),
      target: "browser",
      format: "esm",
      minify: true,
      plugins: name === "mue-telemetry-no-scrubber" ? [stubScrubber] : [],
    });
    if (!r.success) throw new AggregateError(r.logs, `build failed: ${name}`);
    const bytes = new Uint8Array(await r.outputs[0]!.arrayBuffer());
    out[name] = { minified: bytes.byteLength, gzip: Bun.gzipSync(bytes, { level: 9 }).byteLength };
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(JSON.stringify({ section: "B2", unit: "bytes", bundles: out }, null, 2));
