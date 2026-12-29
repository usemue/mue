// B17 driver: the unmodified posthog-js (MIT, the pinned devDependency) in Chromium, pointed at the gate as `api_host`.
// Bundled by `Bun.build` and loaded through playwright-core (`runPosthogDriver("posthog-js")` in test/telemetry-mock.ts).
// The page sets `window.DRIVER` ({key, host, release, environment, distinctId, event, flag?}); posthog-js captures the
// event (release and environment as properties) for the bootstrapped distinct id with request batching off, reads the
// flag once `/flags` answered, and the result lands in `window.DRIVER_DONE` after the capture request has completed.
import posthog from "posthog-js";

// `burst` (P3 step 0, the v0 refusal probe): `count` events with a `seq` property (and `blob` random characters each), with
// posthog-js's default request batching, then the page waits until no capture request has completed for `settleMs`.
interface Config { key: string; host: string; release: string; environment: string; distinctId: string; event: string; flag?: string; burst?: { count: number; blob: number; settleMs: number } }

const w = window as unknown as { DRIVER: Config; DRIVER_DONE?: unknown };
const c = w.DRIVER;

// Capture requests to the gate's v0 paths.
const capturePaths = /\/(e|i\/v0\/e|batch|capture)\/?$/;
const isCapture = (u: string) => {
  try {
    const url = new URL(u, location.href);
    return url.origin === new URL(c.host).origin && capturePaths.test(url.pathname);
  } catch {
    return false;
  }
};
// posthog-js keeps its own reference to fetch (taken at import, before this module's body runs), so its requests are
// read from the Resource Timing entries instead: a capture request that completed (its status is 0 cross-origin; the
// gate's capture answer is a 200 whatever it took, and the bench checks the event landed).
const captures = () =>
  (performance.getEntriesByType("resource") as (PerformanceResourceTiming & { responseStatus?: number })[])
    .filter((e) => isCapture(e.name) && e.responseEnd > 0)
    .map((e) => ({ status: e.responseStatus ?? 0 }));

const until = async (f: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
};

async function run(): Promise<Record<string, unknown>> {
  let flagsLoaded = false;
  let flagErrors = false;
  posthog.init(c.key, {
    api_host: c.host,
    autocapture: false, capture_pageview: false, capture_pageleave: false, rageclick: false, capture_dead_clicks: false, capture_exceptions: false, capture_performance: false,
    disable_session_recording: true, disable_surveys: true, disable_product_tours: true, disable_conversations: true, disable_web_experiments: true,
    disable_external_dependency_loading: true, persistence: "memory", request_batching: false,
    // Headless Chromium's user agent is on posthog-js's bot list, whose events it drops before sending.
    opt_out_useragent_filter: true,
    bootstrap: { distinctID: c.distinctId, isIdentifiedID: true },
  });
  posthog.onFeatureFlags((_f, _v, ctx) => {
    flagsLoaded = true;
    flagErrors = !!ctx?.errorsLoading;
  });
  posthog.register({ $release: c.release, release: c.release, environment: c.environment });
  posthog.capture(c.event);
  const sent = await until(() => captures().length > 0, 15_000);
  let flag: unknown = null;
  if (c.flag) {
    if (!(await until(() => flagsLoaded, 15_000))) return { ok: false, error: "flags never loaded" };
    flag = posthog.getFeatureFlag(c.flag, { send_event: false }) ?? null;
  }
  return { ok: sent, sdk: "posthog-js", version: posthog.version, flag, flag_errors: flagErrors, captures: captures(), distinct_id: posthog.get_distinct_id() };
}

/** Random base64 text of `n` characters (incompressible enough that gzip keeps a > 1 MB batch over 1 MB). */
const randomText = (n: number) => {
  let out = "";
  while (out.length < n) out += btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(3 * 1024))));
  return out.slice(0, n);
};

async function burst(b: NonNullable<Config["burst"]>): Promise<Record<string, unknown>> {
  posthog.init(c.key, {
    api_host: c.host,
    autocapture: false, capture_pageview: false, capture_pageleave: false, rageclick: false, capture_dead_clicks: false, capture_exceptions: false, capture_performance: false,
    disable_session_recording: true, disable_surveys: true, disable_product_tours: true, disable_conversations: true, disable_web_experiments: true,
    disable_external_dependency_loading: true, persistence: "memory", advanced_disable_flags: true, opt_out_useragent_filter: true,
    bootstrap: { distinctID: c.distinctId, isIdentifiedID: true },
  });
  for (let i = 0; i < b.count; i++) posthog.capture(c.event, { seq: i, ...(b.blob ? { blob: randomText(b.blob) } : {}) });
  let seen = -1;
  let since = Date.now();
  while (Date.now() - since < b.settleMs) {
    if (captures().length !== seen) {
      seen = captures().length;
      since = Date.now();
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return { ok: true, sdk: "posthog-js", version: posthog.version, captures: captures() };
}

(c.burst ? burst(c.burst) : run()).then((r) => (w.DRIVER_DONE = r), (e) => (w.DRIVER_DONE = { ok: false, error: String(e) }));
