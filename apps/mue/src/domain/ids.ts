// Prefixed ULIDs: th_ thread, ch_ channel, cl_ claim, mb_ member, qn_ question …
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

export type IdPrefix =
  | "th" | "ch" | "cl" | "mb" | "pj" | "tk" | "rq" | "qn" | "ss" | "et" | "ov" | "doc"
  | "hk" | "cf" | "cd" | "ms" | "ks" | "sg" | "fl" | "hs" | "ft"
  // Telemetry (ADR 0018): project, gate, issue, public key; P2: feature flag, feedback.
  | "tp" | "tg" | "ei" | "ky" | "ff" | "fb"
  | "st" | "it"
  // Email (ADR 0019): inbound receipt, outbound draft, provider event, contact.
  | "ib" | "eo" | "ev" | "ec"
  // Rolodex (ADR 0024): a tag put on a contact, a note about one, a proposal, what a person decided about some.
  | "xt" | "cn" | "cp" | "cx"
  // A machine asking to run a person's own agent (ADR 0027).
  | "ac"
  // An account linked at a sign-in provider (ADR 0030), a request to join.
  | "mi" | "sr"
  // Server-run adapters (ADR 0028): a runner's key, a lead thread's vendor session.
  | "rk" | "rs"
  // Live preview (ADR 0022).
  | "pv"
  // Channel reroute (ADR 0023).
  | "rr";

export function newId(prefix: IdPrefix, now = Date.now()): string {
  let time = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = ALPHABET[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let rand = "";
  for (const b of bytes) rand += ALPHABET[b % 32];
  return `${prefix}_${time}${rand}`;
}

export function randomToken(bytes = 32): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
}

/** No letters or digits that look alike. */
const READABLE = "ACDEFGHJKLMNPQRTUVWXY34679";

/** A random code of `n` characters for a person to read, compare or type. */
export const readableCode = (n: number): string => [...crypto.getRandomValues(new Uint32Array(n))].map((x) => READABLE[x % READABLE.length]).join("");

export function sha256(data: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}
