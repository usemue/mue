#!/usr/bin/env bun
// The benchmark corpus (plan "Shared benchmark"): 40 realistic error events in 6 stack shapes (JS browser minified,
// JS Node/Bun, Python, JVM, Go, Rust), each 2–8 KB, generated from a fixed seed and committed under
// test/fixtures/telemetry/corpus/: `NN-<shape>.envelope` (one event item) and `index.json`. Rerunning writes the same
// bytes.
//   bun scripts/telemetry-corpus.ts [--check]   (--check: fail when the committed files differ)
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { jsonPayload, serializeEnvelope } from "../src/telemetry/envelope.ts";
import type { Breadcrumb, ExceptionValue, Frame, TelemetryEvent } from "../src/telemetry/event.ts";

const OUT = join(import.meta.dir, "../test/fixtures/telemetry/corpus");
const SEED = 0x4d554531;
const COUNT = 40;
const MIN = 2048;
const MAX = 8192;
/** Breadcrumbs three events took on so P1's lite body (cut in P4) reached MIN: kept, so the envelopes stay the same bytes. */
const LITE_PAD: Record<number, number> = { 5: 2, 10: 2, 32: 2 };

/** mulberry32: small, fixed, good enough for fixtures. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!,
    hex: (n: number) => Array.from({ length: n }, () => Math.floor(next() * 16).toString(16)).join(""),
  };
}
type R = ReturnType<typeof rng>;

const SHAPES = ["js-browser-min", "js-node", "python", "jvm", "go", "rust"] as const;
type Shape = (typeof SHAPES)[number];

const WORDS = ["order", "cart", "invoice", "user", "session", "payment", "report", "upload", "search", "profile", "billing", "export", "import", "sync", "queue", "cache"];
const VERBS = ["load", "save", "render", "fetch", "parse", "validate", "apply", "build", "resolve", "handle", "process", "update"];
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);

function frames(r: R, shape: Shape, n: number): Frame[] {
  const out: Frame[] = [];
  for (let i = 0; i < n; i++) {
    const w = r.pick(WORDS);
    const v = r.pick(VERBS);
    const lib = i < n * 0.4;
    switch (shape) {
      case "js-browser-min":
        out.push(lib
          ? { filename: `https://app.example.com/assets/vendor-${r.hex(8)}.js`, function: r.pick(["e", "t", "n", "Xn", "Ut", "ko"]), lineno: 1, colno: r.int(1000, 400000), in_app: false }
          : { filename: `https://app.example.com/assets/index-${["3f9a2c1b", "7d41b02e"][i % 2]}.js`, function: r.pick(["a", "Qe", "Rt", "zi", "Lo"]), lineno: 1, colno: r.int(1000, 90000), in_app: true });
        break;
      case "js-node":
        out.push(lib
          ? { filename: `/srv/app/node_modules/${r.pick(["hono", "postgres", "effect", "yaml"])}/dist/index.js`, function: `${r.pick(["dispatch", "handle", "run", "next"])}`, lineno: r.int(10, 4000), colno: r.int(1, 80), in_app: false }
          : { filename: `/srv/app/src/${w}/${v}.ts`, function: `${v}${cap(w)}`, lineno: r.int(5, 600), colno: r.int(1, 60), in_app: true, context_line: `    const ${w} = await ${v}${cap(w)}(ctx, input);`, pre_context: [`  // ${v} the ${w}`, `  if (!input) throw new Error("no ${w}");`], post_context: [`  return ${w};`, "}"] });
        break;
      case "python":
        out.push(lib
          ? { filename: `django/core/handlers/${r.pick(["base", "exception"])}.py`, abs_path: `/usr/lib/python3.13/site-packages/django/core/handlers/base.py`, module: "django.core.handlers.base", function: r.pick(["_get_response", "inner", "__call__"]), lineno: r.int(20, 300), in_app: false }
          : { filename: `app/${w}/${v}.py`, abs_path: `/srv/app/app/${w}/${v}.py`, module: `app.${w}.${v}`, function: `${v}_${w}`, lineno: r.int(5, 400), in_app: true, context_line: `    ${w} = ${v}_${w}(request, pk)`, vars: { request: "<WSGIRequest: GET '/api/" + w + "'>", pk: String(r.int(1, 99999)) } });
        break;
      case "jvm":
        out.push(lib
          ? { module: `org.springframework.web.servlet.${r.pick(["DispatcherServlet", "FrameworkServlet", "mvc.method.annotation.ServletInvocableHandlerMethod"])}`, function: r.pick(["doDispatch", "service", "invokeAndHandle"]), filename: "DispatcherServlet.java", lineno: r.int(100, 1200), in_app: false }
          : { module: `com.example.${w}.${cap(w)}${cap(v)}Service`, function: `${v}${cap(w)}`, filename: `${cap(w)}${cap(v)}Service.java`, lineno: r.int(20, 500), in_app: true });
        break;
      case "go":
        out.push(lib
          ? { module: "net/http", function: r.pick(["HandlerFunc.ServeHTTP", "serverHandler.ServeHTTP", "(*conn).serve"]), filename: "server.go", abs_path: "/usr/local/go/src/net/http/server.go", lineno: r.int(2000, 3500), in_app: false }
          : { module: `example.com/app/internal/${w}`, function: `(*${cap(w)}Service).${cap(v)}`, filename: `${w}/${v}.go`, abs_path: `/src/app/internal/${w}/${v}.go`, lineno: r.int(10, 400), in_app: true });
        break;
      case "rust":
        out.push(lib
          ? { function: `tokio::runtime::task::${r.pick(["harness::poll", "core::Core<T,S>::poll", "raw::poll"])}`, filename: "harness.rs", abs_path: "/root/.cargo/registry/src/tokio-1.47.1/src/runtime/task/harness.rs", lineno: r.int(100, 600), in_app: false }
          : { function: `app::${w}::${v}_${w}`, filename: `src/${w}.rs`, abs_path: `/build/app/src/${w}.rs`, lineno: r.int(10, 400), colno: r.int(1, 40), in_app: true, instruction_addr: `0x${r.hex(12)}` } as Frame);
        break;
    }
  }
  return out;
}

const PLATFORM: Record<Shape, string> = { "js-browser-min": "javascript", "js-node": "node", python: "python", jvm: "java", go: "go", rust: "native" };
const SDK: Record<Shape, { name: string; version: string }> = {
  "js-browser-min": { name: "sentry.javascript.browser", version: "10.78.0" },
  "js-node": { name: "sentry.javascript.bun", version: "10.78.0" },
  python: { name: "sentry.python", version: "2.75.0" },
  jvm: { name: "sentry.java", version: "8.64.0" },
  go: { name: "sentry.go", version: "0.50.0" },
  rust: { name: "sentry.rust", version: "0.49.6" },
};
const TYPES: Record<Shape, string[]> = {
  "js-browser-min": ["TypeError", "ReferenceError", "RangeError", "ChunkLoadError"],
  "js-node": ["TypeError", "PostgresError", "ZodError", "AbortError"],
  python: ["KeyError", "ValueError", "IntegrityError", "TimeoutError"],
  jvm: ["java.lang.NullPointerException", "java.lang.IllegalStateException", "org.springframework.dao.DataIntegrityViolationException"],
  go: ["*errors.errorString", "*url.Error", "*pq.Error"],
  rust: ["std::io::Error", "serde_json::Error", "anyhow::Error"],
};

function event(r: R, i: number, shape: Shape, nFrames: number, nCrumbs: number): TelemetryEvent {
  const w = r.pick(WORDS);
  const type = r.pick(TYPES[shape]);
  const value = `${r.pick(VERBS)} ${w} ${r.int(1, 99999)} failed: ${r.pick(["cannot read properties of undefined (reading 'id')", "connection reset by peer", "duplicate key value violates unique constraint", "deadline exceeded after 5000ms", "invalid input syntax for type uuid", "index out of range [3] with length 3"])}`;
  const primary: ExceptionValue = { type, value, mechanism: { type: shape === "js-browser-min" ? "onerror" : "generic", handled: r.next() > 0.3 }, stacktrace: { frames: frames(r, shape, nFrames) } };
  const chained = shape === "jvm" || shape === "python";
  const values: ExceptionValue[] = chained ? [{ type: shape === "jvm" ? "java.sql.SQLException" : "psycopg.errors.UniqueViolation", value: `underlying ${w} error`, stacktrace: { frames: frames(r, shape, Math.max(3, nFrames >> 2)) } }, primary] : [primary];
  const t0 = 1796700000 + i * 37;
  const crumbs: Breadcrumb[] = Array.from({ length: nCrumbs }, (_, k) => {
    const kind = r.pick(["http", "navigation", "ui.click", "console", "query"]);
    return {
      timestamp: t0 - (nCrumbs - k) * 1.7, category: kind, level: r.pick(["info", "info", "warning"]),
      ...(kind === "http" ? { type: "http", data: { method: r.pick(["GET", "POST", "PATCH"]), url: `https://api.example.com/v2/${r.pick(WORDS)}s/${r.int(1, 9999)}`, status_code: r.pick([200, 200, 201, 404, 500]) } }
        : kind === "navigation" ? { data: { from: `/${r.pick(WORDS)}`, to: `/${r.pick(WORDS)}/${r.int(1, 999)}` } }
        : kind === "query" ? { message: `select * from ${r.pick(WORDS)}s where id = $1 and tenant_id = $2 limit 1` }
        : { message: `${r.pick(VERBS)} ${r.pick(WORDS)} (${r.int(1, 999)} items)` }),
    };
  });
  const server = shape !== "js-browser-min";
  return {
    event_id: r.hex(32), timestamp: t0, platform: PLATFORM[shape], level: "error", logger: server ? `app.${w}` : undefined,
    release: `${shape.split("-")[0]}-app@${r.int(1, 4)}.${r.int(0, 20)}.${r.int(0, 9)}`, environment: r.pick(["production", "production", "staging"]),
    server_name: server ? `app-${r.int(1, 12)}.internal` : undefined, transaction: `${r.pick(["GET", "POST"])} /api/${w}s/{id}`,
    exception: { values },
    breadcrumbs: { values: crumbs },
    request: { url: `https://app.example.com/${w}s/${r.int(1, 9999)}?tab=${r.pick(["summary", "history"])}`, method: server ? r.pick(["GET", "POST"]) : "GET", headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0 Safari/537.36", Accept: "application/json", "Accept-Language": "en-CA,en;q=0.9,fr;q=0.8", Referer: `https://app.example.com/${r.pick(WORDS)}` } },
    contexts: {
      trace: { trace_id: r.hex(32), span_id: r.hex(16), parent_span_id: r.hex(16) },
      os: { name: server ? "Linux" : r.pick(["Windows", "macOS", "Android"]), version: `${r.int(5, 14)}.${r.int(0, 9)}` },
      runtime: { name: { "js-browser-min": "Chrome", "js-node": "bun", python: "CPython", jvm: "OpenJDK", go: "go", rust: "rustc" }[shape], version: `${r.int(1, 27)}.${r.int(0, 9)}.${r.int(0, 9)}` },
      ...(server ? { device: { arch: "x86_64", memory_size: 8 * 1024 ** 3, processor_count: r.pick([2, 4, 8]) } } : { browser: { name: "Chrome", version: "156.0.8078.79" } }),
    },
    tags: { route: `/${w}s/:id`, region: r.pick(["ca-central-1", "us-east-1"]), feature: r.pick(["checkout-v2", "search-beta", "default"]) },
    extra: { [`${w}_id`]: r.int(1, 99999), attempt: r.int(1, 3), queue_depth: r.int(0, 300) },
    user: { id: `u_${r.hex(10)}` },
    sdk: SDK[shape],
  } as TelemetryEvent;
}

const enc = new TextEncoder();
const envelopeBytes = (e: TelemetryEvent) => serializeEnvelope({ header: { event_id: e.event_id, sent_at: new Date(e.timestamp * 1000).toISOString(), sdk: e.sdk }, items: [{ header: { type: "event" }, payload: jsonPayload(e) }] });

export interface CorpusEntry { file: string; shape: Shape; platform: string; envelope_bytes: number }

export function generate(): { files: Record<string, Uint8Array>; index: CorpusEntry[] } {
  const r = rng(SEED);
  const files: Record<string, Uint8Array> = {};
  const index: CorpusEntry[] = [];
  for (let i = 0; i < COUNT; i++) {
    const shape = SHAPES[i % SHAPES.length]!;
    const target = r.int(2600, 7600);
    const state = r.next() * 2 ** 32;
    let nFrames = 6;
    let nCrumbs = 2;
    let ev = event(rng(state), i, shape, nFrames, nCrumbs);
    // Grow until the envelope reaches its target size.
    while (envelopeBytes(ev).byteLength < target && nFrames < 60) {
      nFrames += 2;
      nCrumbs += 1;
      ev = event(rng(state), i, shape, nFrames, nCrumbs);
    }
    if (LITE_PAD[i]) ev = event(rng(state), i, shape, nFrames, nCrumbs + LITE_PAD[i]!);
    const env = envelopeBytes(ev);
    if (env.byteLength > MAX || env.byteLength < MIN) throw new Error(`event ${i} (${shape}): ${env.byteLength} bytes`);
    const base = `${String(i + 1).padStart(2, "0")}-${shape}`;
    files[`${base}.envelope`] = env;
    index.push({ file: `${base}.envelope`, shape, platform: ev.platform, envelope_bytes: env.byteLength });
  }
  files["index.json"] = enc.encode(`${JSON.stringify({ about: "B4/B5/B10 corpus: scripts/telemetry-corpus.ts, fixed seed; do not edit by hand", seed: SEED, events: index }, null, 1)}\n`);
  return { files, index };
}

/** The committed corpus, read back: each event's envelope. */
export function loadCorpus(dir = OUT): { entry: CorpusEntry; envelope: Uint8Array }[] {
  const idx = JSON.parse(readFileSync(join(dir, "index.json"), "utf8")) as { events: CorpusEntry[] };
  return idx.events.map((entry) => ({ entry, envelope: new Uint8Array(readFileSync(join(dir, entry.file))) }));
}

if (import.meta.main) {
  const { files } = generate();
  const check = process.argv.includes("--check");
  const differ: string[] = [];
  if (!check) mkdirSync(OUT, { recursive: true });
  for (const [name, bytes] of Object.entries(files)) {
    const path = join(OUT, name);
    if (check) {
      if (!existsSync(path) || Buffer.compare(readFileSync(path), Buffer.from(bytes)) !== 0) differ.push(name);
    } else writeFileSync(path, bytes);
  }
  if (check && differ.length) {
    console.error(`corpus differs from the generator: ${differ.join(", ")}`);
    process.exit(1);
  }
  console.log(`${check ? "checked" : "wrote"} ${Object.keys(files).length} files in ${OUT}`);
}
