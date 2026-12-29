// Provenance: page URLs as `@mue/telemetry` records them (an event's request, a feedback's page, an inline script's stack
// frame): sign-in secrets are taken out before anything else sees the URL, `beforeSend` and `scrub: false` included.
// Written for Mue; no FSL (Sentry server, Relay, sentry-cli) or PolyForm (Bugsink) source was consulted (A12).
import { DENY_KEYS, sensitiveKey } from "../telemetry/scrub.ts";

const DENY = new Set(DENY_KEYS);

/** An OAuth code, a login link's ticket (`/login?t=…`), or any name the scrubber filters (`id_token`, `access_token`, …). */
function secret(param: string): boolean {
  const eq = param.indexOf("=");
  if (eq < 0) return false; // `#t` is a place on the page, not a value
  let name = param.slice(0, eq);
  try {
    name = decodeURIComponent(name);
  } catch {
    // a stray `%`: judged as written
  }
  name = name.replace(/^\W+/, ""); // a hash route's or a hashbang's: `#/code=…`, `#!code=…`
  return /^(code|t)$/i.test(name) || sensitiveKey(name, DENY);
}

const strip = (params: string) => params.split("&").filter((p) => !secret(p)).join("&");

/** `url` without its secret parameters, in the query and in the hash (`#id_token=…`, a hash route's `#/cb?code=…`). */
export function pageUrl(url: string): string {
  const [page = "", ...hash] = url.split("#");
  const clean = (part: string, query: boolean) => {
    const q = part.indexOf("?");
    const path = q < 0 ? part : part.slice(0, q);
    const params = q < 0 ? "" : strip(part.slice(q + 1));
    return (query ? path : strip(path)) + (params ? `?${params}` : "");
  };
  const rest = clean(hash.join("#"), false);
  return clean(page, true) + (rest ? `#${rest}` : "");
}
