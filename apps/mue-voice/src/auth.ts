// Who may call the relay. The voice platform sends a shared secret header on tool and call-start webhooks (its tool
// webhooks carry no signature of their own), and signs its post-call webhooks with HMAC-SHA256.
import { createHmac, timingSafeEqual } from "node:crypto";

export const SECRET_HEADER = "x-mue-voice-secret";
/** The call session, bound to the `secret__` dynamic variable: secret variables may only be sent as tool headers. */
export const SESSION_HEADER = "x-mue-session";
export const SIGNATURE_HEADER = "elevenlabs-signature";
/** How old a signed post-call webhook may be (the provider SDK's own tolerance). */
const TOLERANCE_S = 30 * 60;

export function sameSecret(given: string | null, secret: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** `t=<unix seconds>,v0=<hex HMAC-SHA256 of "<t>.<body>">`, as ElevenLabs signs post-call webhooks. */
export function sign(body: string, secret: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v0=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}

/** A signature header's time and HMAC when it could be valid now, else null: what can be checked before the body is read. */
export function signatureOf(header: string | null, nowMs = Date.now()): { t: number; v0: string } | null {
  if (!header) return null;
  const parts = Object.fromEntries(header.split(",").map((kv) => kv.trim().split("=", 2) as [string, string]));
  const t = Number(parts["t"]);
  const v0 = parts["v0"];
  if (!Number.isInteger(t) || !v0 || Math.abs(nowMs / 1000 - t) > TOLERANCE_S) return null;
  return { t, v0 };
}

export function signedBy(header: string | null, body: string, secret: string, nowMs = Date.now()): boolean {
  const s = signatureOf(header, nowMs);
  return !!s && sameSecret(s.v0, createHmac("sha256", secret).update(`${s.t}.${body}`).digest("hex"));
}
