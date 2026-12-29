// Provenance: Standard Webhooks (standardwebhooks.com, the open specification): `webhook-id`, `webhook-timestamp`,
// `webhook-signature: v1,<base64 HMAC-SHA256 over "{id}.{timestamp}.{body}">`, secrets as `whsec_<base64>`. Written for
// Mue with WebCrypto so the gate signs on Workers; the server verifies with `hooks.ts`'s `verifySignature`. No FSL or
// PolyForm source was consulted (A12). Web APIs only.
import { hexId } from "./normalize.ts";

const enc = new TextEncoder();

function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64encode(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

/** The raw key bytes of a `whsec_…` secret (or a bare base64 one). */
export function secretBytes(secret: string): Uint8Array {
  return b64decode(secret.replace(/^whsec_/, ""));
}

/** A fresh `whsec_` secret (24 random bytes). */
export function newSecret(): string {
  return `whsec_${b64encode(crypto.getRandomValues(new Uint8Array(24)))}`;
}

const keys = new Map<string, Promise<CryptoKey>>();
function hmacKey(secret: string): Promise<CryptoKey> {
  let k = keys.get(secret);
  if (!k) {
    k = crypto.subtle.importKey("raw", secretBytes(secret) as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    if (keys.size > 64) keys.clear();
    keys.set(secret, k);
  }
  return k;
}

/** `v1,<base64>` over `{id}.{timestamp}.{body}`. */
export async function signature(secret: string, id: string, timestamp: number, body: string): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(`${id}.${timestamp}.${body}`) as BufferSource);
  return `v1,${b64encode(new Uint8Array(mac))}`;
}

/** The three Standard Webhooks headers for one request. */
export async function signedHeaders(secret: string, body: string, opts: { id?: string; now?: number } = {}): Promise<Record<string, string>> {
  const id = opts.id ?? `msg_${hexId(12)}`;
  const ts = Math.floor((opts.now ?? Date.now()) / 1000);
  return { "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": await signature(secret, id, ts, body) };
}
