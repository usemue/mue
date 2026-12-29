// B13/B15 browser checks, bundled by `Bun.build` and loaded in Chromium through playwright-core (`browserCheck` in
// test/telemetry-mock.ts). The page sets `window.CHECK`; the result lands in `window.CHECK_DONE`.
// - mode `feedback` (S6): a MutationObserver on the whole document and the stylesheet / `<style>` / `<link
//   rel=stylesheet>` counts before, then the SDK (@mue/telemetry or @sentry/browser) inits, captures an error and sends
//   headless feedback for its event id, flushes; then the counts after and every mutation seen: the SDK must touch no
//   DOM and add no styles.
// - mode `flags` (@sentry/browser): the featureFlagsIntegration records the flags given, the user is set, an error is
//   captured: `contexts.flags` as the MIT sentry-javascript integration writes it.
import * as Sentry from "@sentry/browser";
import { init as initMue } from "../../../../../src/sdk/telemetry.ts";

interface Check {
  mode: "feedback" | "flags";
  sdk: "mue" | "sentry";
  dsn: string;
  release: string;
  environment: string;
  message: string;
  feedback?: { message: string; name?: string; email?: string; url?: string; tags?: Record<string, string> };
  flags?: Record<string, boolean>;
  distinctId?: string;
}

const w = window as unknown as { CHECK: Check; CHECK_DONE?: unknown };
const c = w.CHECK;

const styles = () => ({
  stylesheets: document.styleSheets.length,
  styles: document.querySelectorAll("style, link[rel~='stylesheet']").length,
});

async function feedback(): Promise<Record<string, unknown>> {
  // The page's own parsing (the parser adding <body> after this head script) is not the SDK's: start once it is done.
  if (document.readyState === "loading") await new Promise((r) => document.addEventListener("DOMContentLoaded", r, { once: true }));
  const records: MutationRecord[] = [];
  const observer = new MutationObserver((rs) => records.push(...rs));
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  const before = styles();
  const f = c.feedback ?? { message: "feedback" };
  let eventId: string | undefined;
  let feedbackId: string | undefined;
  let flushed: boolean;
  if (c.sdk === "mue") {
    const client = initMue({ dsn: c.dsn, release: c.release, environment: c.environment, scrub: true, autoCapture: false });
    eventId = client.captureException(new Error(c.message));
    feedbackId = client.captureFeedback({ eventId, message: f.message, ...(f.name ? { name: f.name } : {}), ...(f.email ? { email: f.email } : {}), ...(f.url ? { url: f.url } : {}), ...(f.tags ? { tags: f.tags } : {}) });
    flushed = await client.flush(10_000);
  } else {
    Sentry.init({ dsn: c.dsn, release: c.release, environment: c.environment });
    eventId = Sentry.captureException(new Error(c.message));
    feedbackId = Sentry.captureFeedback(
      { message: f.message, ...(f.name ? { name: f.name } : {}), ...(f.email ? { email: f.email } : {}), ...(f.url ? { url: f.url } : {}), associatedEventId: eventId },
      f.tags ? { captureContext: { tags: f.tags } } : {},
    );
    flushed = await Sentry.flush(10_000);
  }
  // Let any deferred DOM work the SDK queued run before the observer is read.
  await new Promise((r) => setTimeout(r, 300));
  records.push(...observer.takeRecords());
  observer.disconnect();
  const after = styles();
  return {
    ok: flushed, eventId, feedbackId,
    mutations: records.length,
    mutation_summary: records.slice(0, 20).map((r) => ({ type: r.type, target: r.target.nodeName, added: Array.from(r.addedNodes, (n) => n.nodeName), attribute: r.attributeName })),
    styles_before: before.styles, styles_after: after.styles, stylesheets_before: before.stylesheets, stylesheets_after: after.stylesheets,
  };
}

async function flags(): Promise<Record<string, unknown>> {
  if (c.sdk !== "sentry") return { ok: false, error: "mode flags is @sentry/browser only" };
  if (typeof Sentry.featureFlagsIntegration !== "function") return { ok: false, error: "@sentry/browser has no featureFlagsIntegration" };
  Sentry.init({ dsn: c.dsn, release: c.release, environment: c.environment, integrations: [Sentry.featureFlagsIntegration()] });
  const integration = Sentry.getClient()?.getIntegrationByName<Sentry.FeatureFlagsIntegration>("FeatureFlags");
  if (!integration) return { ok: false, error: "the FeatureFlags integration did not register" };
  for (const [k, v] of Object.entries(c.flags ?? {})) integration.addFeatureFlag(k, v);
  if (c.distinctId) Sentry.setUser({ id: c.distinctId });
  const eventId = Sentry.captureException(new Error(c.message));
  return { ok: await Sentry.flush(10_000), eventId, integration: true };
}

(c.mode === "flags" ? flags() : feedback()).then((r) => (w.CHECK_DONE = r), (e) => (w.CHECK_DONE = { ok: false, error: String(e) }));
