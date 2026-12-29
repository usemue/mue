// Provenance: Mue's scrubber (src/telemetry/scrub.ts) offered to the official JS SDKs through their public `beforeSend`
// and `beforeBreadcrumb` options, as the MIT-licensed sentry-javascript documents them in its option types. Written for
// Mue; no FSL (Sentry server, Relay, sentry-cli) or PolyForm (Bugsink) source was consulted (A12). Web APIs only.
import type { Breadcrumb, TelemetryEvent } from "../telemetry/event.ts";
import { scrubber, type ScrubRules } from "../telemetry/scrub.ts";

/**
 * `Sentry.init({ dsn, ...mueScrub() })`: the same rules as `@mue/telemetry` and the gate, run on the SDK's own event.
 * Never drops an event; returns a scrubbed copy.
 */
export function mueScrub(rules?: ScrubRules): { beforeSend<E extends object>(event: E): E; beforeBreadcrumb<B extends object>(crumb: B): B } {
  const s = scrubber(rules);
  return {
    beforeSend(event) {
      // The SDK's processing metadata holds live objects (scopes, the request) and is never sent: pass it through.
      const { sdkProcessingMetadata, ...rest } = event as { sdkProcessingMetadata?: unknown };
      const out = s.event(rest as TelemetryEvent) as unknown as typeof event & { sdkProcessingMetadata?: unknown };
      if (sdkProcessingMetadata !== undefined) out.sdkProcessingMetadata = sdkProcessingMetadata;
      return out;
    },
    beforeBreadcrumb(crumb) {
      return s.breadcrumb(crumb as Breadcrumb) as unknown as typeof crumb;
    },
  };
}
