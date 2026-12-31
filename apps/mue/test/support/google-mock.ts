// A stand-in for Google's sign-in, which signs real ID tokens: discovery, keys and the token endpoint. The person's part, at the
// authorization page, is `consent`: it answers with the code Google would send back for an account.
const ISSUER = "https://accounts.google.com";
const b64 = (v: string | ArrayBuffer | Uint8Array) => Buffer.from(typeof v === "string" ? v : new Uint8Array(v as ArrayBuffer)).toString("base64url");
const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const pair = () => crypto.subtle.generateKey({ ...RSA, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;

export interface Account { sub: string; email?: string; email_verified?: boolean; hd?: string; name?: string }
/** What goes wrong with an answer, on purpose. */
export interface Twist { forged?: boolean; claims?: Record<string, unknown>; refresh?: string | null; error?: string }

export async function googleMock(o: { clientId: string; clientSecret: string }) {
  const keys = await pair(), forger = await pair();
  const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const codes = new Map<string, { account: Account; q: URLSearchParams; twist: Twist }>();
  /** Accounts that gave their consent before: Google gives them no refresh token again unless asked for consent. */
  const consented = new Set<string>();
  const calls: string[] = [];
  /** Refresh tokens it gave and takes, by the account each is for; those it was asked to take, in order. */
  const tokens = new Map<string, Account>(), tried: string[] = [];
  let n = 0;
  const mock = {
    calls, consented, tried,
    /** What the next tries of a refresh token get instead of an answer, until it is null: a status and error, no answer at all, or, valid, a new token. */
    refreshes: null as null | { status: number; error?: string } | "timeout" | { next: string },
    /** While set, a refresh token's answer waits for it. */
    hold: null as Promise<unknown> | null,
    /** The account ends, or its password changes: its refresh tokens are refused from now on. */
    end(sub: string) {
      for (const [token, a] of tokens) if (a.sub === sub) tokens.delete(token);
      consented.delete(sub);
    },
    /** The account's holder agrees at `url`: what comes back to the callback, as its query. */
    consent(url: string, account: Account, twist: Twist = {}): string {
      const q = new URL(url).searchParams;
      const code = `code-${++n}`;
      codes.set(code, { account, q, twist });
      return `?${new URLSearchParams({ state: q.get("state")!, code, iss: ISSUER })}`;
    },
    async fetch(url: string, init: RequestInit = {}): Promise<Response> {
      calls.push(url);
      const json = (v: unknown, status = 200) => Response.json(v, { status });
      if (url === `${ISSUER}/.well-known/openid-configuration`) {
        return json({
          issuer: ISSUER, authorization_endpoint: `${ISSUER}/o/oauth2/v2/auth`, token_endpoint: "https://oauth2.googleapis.com/token", jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
          response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"], code_challenge_methods_supported: ["S256"], authorization_response_iss_parameter_supported: true,
        });
      }
      if (url === "https://www.googleapis.com/oauth2/v3/certs") return json({ keys: [jwk] });
      if (url !== "https://oauth2.googleapis.com/token") return json({ error: "not_found" }, 404);
      const body = new URLSearchParams(String(init.body));
      const idToken = async (account: Account, nonce: string | null, twist: Twist = {}) => {
        const now = Math.floor(Date.now() / 1000);
        const head = b64(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" }));
        const claims = b64(JSON.stringify({ iss: ISSUER, aud: o.clientId, iat: now, exp: now + 3600, ...(nonce ? { nonce } : {}), ...account, ...twist.claims }));
        const signature = await crypto.subtle.sign(RSA, (twist.forged ? forger : keys).privateKey, new TextEncoder().encode(`${head}.${claims}`));
        return `${head}.${claims}.${b64(signature)}`;
      };
      if (body.get("grant_type") === "refresh_token") {
        const token = body.get("refresh_token") ?? "", how = mock.refreshes;
        tried.push(token);
        await mock.hold;
        if (how === "timeout") throw new DOMException("The operation timed out.", "TimeoutError");
        if (how && "status" in how) return how.error ? json({ error: how.error }, how.status) : new Response("busy", { status: how.status });
        if (body.get("client_id") !== o.clientId || body.get("client_secret") !== o.clientSecret) return json({ error: "invalid_client" }, 401);
        const account = tokens.get(token);
        if (!account) return json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400);
        if (how) {
          tokens.delete(token);
          tokens.set(how.next, account);
        }
        return json({ access_token: "at", token_type: "Bearer", expires_in: 3599, scope: "openid email profile", id_token: await idToken(account, null), ...(how ? { refresh_token: how.next } : {}) });
      }
      const given = codes.get(body.get("code") ?? "");
      codes.delete(body.get("code") ?? "");
      if (body.get("client_id") !== o.clientId || body.get("client_secret") !== o.clientSecret) return json({ error: "invalid_client" }, 401);
      const s256 = b64(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.get("code_verifier") ?? "")));
      if (!given || given.q.get("code_challenge") !== s256 || given.q.get("redirect_uri") !== body.get("redirect_uri")) return json({ error: "invalid_grant" }, 400);
      const { account, q, twist } = given;
      if (twist.error) return json({ error: twist.error }, 400);
      const first = q.get("access_type") === "offline" && (q.get("prompt") === "consent" || !consented.has(account.sub));
      consented.add(account.sub);
      const refresh = twist.refresh === undefined ? (first ? `1//refresh-${account.sub}-${n}` : null) : twist.refresh;
      if (refresh) tokens.set(refresh, account);
      return json({ access_token: "at", token_type: "Bearer", expires_in: 3599, scope: "openid email profile", id_token: await idToken(account, q.get("nonce"), twist), ...(refresh ? { refresh_token: refresh } : {}) });
    },
  };
  return mock;
}
