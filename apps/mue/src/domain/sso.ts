// Sign-in providers (ADR 0030): `auth: providers:` in ops/installation.yaml and `emails:` on people's files, compiled.
// Pure: no database, no clock. `server/sso.ts` signs people in with them.
import type { Admission, SecretDef, SsoProviderDef } from "../schema/config.ts";
import { DOMAIN_NAME, parseDuration, type Member } from "./config.ts";
import { normAddress } from "./email.ts";
import { sha256 } from "./ids.ts";

export interface SsoProvider {
  /** Its name in the configuration: permanent, since the accounts linked through it are kept under it (`member_identities.provider_id`). */
  id: string;
  type: string;
  /** Where its accounts' subjects are unique: fixed by its type. */
  issuer: string;
  client_id: string;
  client_secret: string;
  /** By tenant (Google: the Workspace domain). Anyone of no tenant here needs an invite. */
  tenants: Map<string, { admission: Admission; teams: string[] }>;
  refreshCheckMs: number;
  /** Null: what ends a session is not set here. */
  reauthAfterMs: number | null;
}

/** The provider types Mue knows: the issuer of each, and what people call it. */
const TYPES = new Map([["google", { issuer: "https://accounts.google.com", title: "Google" }]]);
export const providerTitle = (p: Pick<SsoProvider, "id" | "type">): string => TYPES.get(p.type)?.title ?? p.id;

/** What a provider says of an account, from its verified ID token. */
export interface ProviderAccount {
  subject: string;
  /** As Mue compares addresses, or null when it gave none. */
  email: string | null;
  /** The provider checked that the account's holder reads mail there. */
  verified: boolean;
  /** Its organization (Google: `hd`), or null for a consumer account. */
  tenant: string | null;
  /** What it says its holder is called: anything at all, so only through `joinName`. */
  name?: string | null;
}

/**
 * The address this provider answers for as this account's own, now, or null. Google's are `@gmail.com` and those of a
 * Workspace (`hd`): any other it checked once, and it may be somebody else's since.
 */
export function ownAddress(a: ProviderAccount): string | null {
  return a.email && a.verified && (a.tenant !== null || a.email.endsWith("@gmail.com")) ? a.email : null;
}

/**
 * How somebody Mue does not know may come in by belonging to a tenant, or null: they need an invite. By the provider's own
 * claim of the tenant alone, and an address it answers for: what an address ends in proves nothing.
 */
export function tenantDoor(p: Pick<SsoProvider, "tenants"> | undefined, a: ProviderAccount): { tenant: string; email: string; mode: "domain_auto" | "domain_approve"; teams: string[] } | null {
  const t = a.tenant === null ? undefined : p?.tenants.get(a.tenant), email = ownAddress(a);
  return !t || t.admission === "invite_only" || a.tenant === null || email === null ? null : { tenant: a.tenant, email, mode: t.admission, teams: t.teams };
}

const HANDLE_LENGTH = 31;
/** The handle of who joins with `email`: what comes before the @, cleaned, then `-2`, `-3`… while it is taken. */
export function joinHandle(email: string, taken: { has(handle: string): boolean }): string {
  const cut = (s: string, length: number) => s.slice(0, length).replace(/-+$/, "");
  const base = cut(email.slice(0, email.lastIndexOf("@")).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-/, ""), HANDLE_LENGTH) || "member";
  let handle = base;
  for (let n = 2; taken.has(handle); n++) handle = `${cut(base, HANDLE_LENGTH - `-${n}`.length)}-${n}`;
  return handle;
}

/** A name as an account gives it, for people to read: one line of at most 80 characters, without control or invisible ones. */
export const joinName = (name: string | null | undefined): string => [...(name ?? "").replace(/\s+/g, " ").replace(/\p{C}/gu, "").trim()].slice(0, 80).join("").trim();

/** The longest a provider's session lasts while nothing checks its account in between (ADR 0030). */
const UNCHECKED_MS = 86_400_000;
/** How long after a sign-in with `p` its person signs in there again, however much the session is used, or null: no such limit. `checked`: there is a refresh token to check the account with. */
export const signInLasts = (p: Pick<SsoProvider, "reauthAfterMs">, checked: boolean): number | null => (checked ? p.reauthAfterMs : Math.min(UNCHECKED_MS, p.reauthAfterMs ?? UNCHECKED_MS));

/** When the provider last took an account's refresh token, and, if it was tried since without an answer about the account, when last and since when. */
export interface LastCheck { refresh_checked_at: Date | null; refresh_error_at: Date | null; refresh_failing_since: Date | null }
const FIRST_RETRY_MS = 60_000;
export const LAST_RETRY_MS = 15 * 60_000;
/**
 * Whether to try an account's refresh token now: every `everyMs`, and after a try without an answer in 1 minute, then twice as
 * long each time up to 15 minutes, less up to a quarter, so that accounts that failed together are not tried together.
 */
export function checkDue(id: string, c: LastCheck, everyMs: number, now: number): boolean {
  const due = (c.refresh_checked_at?.getTime() ?? 0) + everyMs;
  if (now < due || !c.refresh_error_at) return now >= due;
  const tried = c.refresh_error_at.getTime();
  const early = Number.parseInt(sha256(`${id} ${tried}`).slice(0, 8), 16) / 2 ** 32 / 4;
  return now >= tried + Math.min(Math.max(tried - (c.refresh_failing_since?.getTime() ?? tried), FIRST_RETRY_MS), LAST_RETRY_MS) * (1 - early);
}

/** Domains anyone can have an address at: nobody's company, so belonging to one admits nobody. */
const CONSUMER_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "ymail.com", "icloud.com", "me.com", "mac.com",
  "aol.com", "proton.me", "protonmail.com", "pm.me", "gmx.com", "gmx.net", "mail.com", "zoho.com", "yandex.com", "fastmail.com", "hey.com",
]);

const DAY = 86_400_000;

export function compileSso(defs: Readonly<Record<string, typeof SsoProviderDef.Type>>, teams: ReadonlyMap<string, unknown>, secrets: ReadonlyMap<string, SecretDef>, invalid: (message: string) => void): Map<string, SsoProvider> {
  const out = new Map<string, SsoProvider>();
  for (const [id, def] of Object.entries(defs)) {
    const bad = (message: string) => invalid(`auth.providers.${id}: ${message}`);
    const duration = (key: "refresh_check_interval" | "reauth_after", text: string): number => {
      try {
        const ms = parseDuration(text);
        if (ms < 60_000 || ms > 365 * DAY) bad(`${key} is from 1m to 365d`);
        return ms;
      } catch (e) {
        bad(`${key}: ${(e as Error).message}`);
        return 0;
      }
    };
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(id)) bad("a provider's name is at most 31 lower-case letters, digits and dashes");
    const issuer = TYPES.get(def.type)?.issuer;
    if (!issuer) bad(`unknown type '${def.type}' (${[...TYPES.keys()].join(", ")})`);
    if (!def.client_id.trim()) bad("client_id is empty");
    const secret = secrets.get(def.client_secret);
    if (!secret) bad(`unknown secret '${def.client_secret}' (define it in secrets.yaml)`);
    else if (secret.delivery !== "server") bad(`secret '${def.client_secret}' needs delivery: server in secrets.yaml, so that no run is given it`);
    if ((def.admission ?? "invite_only") !== "invite_only") bad(`admission '${def.admission}' needs a tenant: name each domain it lets in under tenants`);
    const tenants: SsoProvider["tenants"] = new Map();
    for (const [tenant, t] of Object.entries(def.tenants ?? {})) {
      if (!DOMAIN_NAME.test(tenant)) bad(`tenant '${tenant}' is not a domain in lower case`);
      else if (t.admission !== "invite_only" && CONSUMER_DOMAINS.has(tenant)) bad(`tenant '${tenant}': anyone can have an address there, so it takes invite_only`);
      for (const team of t.teams ?? []) if (!teams.has(team)) bad(`tenant '${tenant}': unknown team '${team}'`);
      tenants.set(tenant, { admission: t.admission, teams: [...(t.teams ?? [])] });
    }
    out.set(id, {
      id, type: def.type, issuer: issuer ?? "", client_id: def.client_id, client_secret: def.client_secret, tenants,
      refreshCheckMs: duration("refresh_check_interval", def.refresh_check_interval ?? "15m"),
      reauthAfterMs: def.reauth_after === undefined ? null : duration("reauth_after", def.reauth_after),
    });
  }
  return out;
}

/**
 * `emails:` on member files: people's alone, each written as Mue compares it, and once in its file. That no other file has
 * it is the server's to check (`sharedEmails`): whoever may not read these files would learn whose address it is from a refusal
 * that goes away with one of them, whatever the refusal says.
 */
export function compileEmails(members: Iterable<Member>, invalid: { path: string; message: string }[]): void {
  for (const m of members) {
    if (m.emails === undefined) continue;
    const seen = new Set<string>();
    const path = `people/members/${m.handle}.yaml`;
    if (m.kind !== "human") invalid.push({ path, message: "emails: only a person signs in with an address" });
    for (const email of m.emails) {
      const norm = normAddress(email);
      if (norm !== email) invalid.push({ path, message: `emails: '${email}' ${norm ? `is written '${norm}'` : "is not an address"}` });
      if (seen.has(email)) invalid.push({ path, message: `emails: '${email}' is listed twice` });
      seen.add(email);
    }
  }
}

/** Each address that is on a second member's file, naming both files: for administrators alone, who may read them. */
export function sharedEmails(members: Iterable<Member>): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = [];
  const taken = new Map<string, string>();
  for (const m of members) {
    const path = `people/members/${m.handle}.yaml`;
    for (const email of m.emails ?? []) {
      const other = taken.get(email);
      if (other === undefined) taken.set(email, path);
      else out.push({ path, message: `emails: '${email}' is also on ${other}: an address is one person's` });
    }
  }
  return out;
}
