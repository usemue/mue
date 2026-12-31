// Secrets: definitions in configuration, values encrypted in Postgres.
// use / reveal / edit are independent grants. Env delivery, sealed to the owning host
// of a live claim; an agent receives a value only when the secret allows it (agent_visible). Server delivery: Mue's own
// use alone (`serverSecret`); it has no use or reveal grant, so nobody reads it back.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { adminActor, adminInOwnSession, matches, ownSession, type Actor } from "../domain/access.ts";
import type { Snapshot } from "../domain/config.ts";
import { forbidden, invalid, notFound } from "../domain/problem.ts";
import { active, snapshotFor } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import { emit } from "./events.ts";

/** The installation key: 256 bits in a 0600 file next to the data. */
function installationKey(ctx: Ctx): Buffer {
  const path = `${ctx.dataDir}/installation.key`;
  if (!existsSync(path)) {
    mkdirSync(ctx.dataDir, { recursive: true });
    writeFileSync(path, randomBytes(32).toString("base64"), { mode: 0o600, flag: "wx" });
  }
  return Buffer.from(readFileSync(path, "utf8").trim(), "base64");
}

/** A key for one purpose derived from the installation key (HKDF-SHA256, `info` names the purpose): no new secret to keep. */
export function derivedKey(ctx: Ctx, info: string): Uint8Array {
  return new Uint8Array(hkdfSync("sha256", installationKey(ctx), new Uint8Array(0), info, 32));
}

/** `plain` sealed under a derived key for one use of it (`aad`), as one piece of text for a cookie or a column. */
export function sealText(key: Uint8Array, plain: string, aad: string): string {
  const { body, nonce } = seal(Buffer.from(key), Buffer.from(plain), aad);
  return Buffer.concat([nonce, body]).toString("base64url");
}

/** What `sealText` sealed, or null when it is not that, was changed, or was sealed for something else. */
export function openText(key: Uint8Array, sealed: string, aad: string): string | null {
  const raw = Buffer.from(sealed, "base64url");
  if (raw.length < 28) return null;
  try {
    return open(Buffer.from(key), raw.subarray(12), raw.subarray(0, 12), aad).toString();
  } catch {
    return null;
  }
}

function seal(key: Buffer, plain: Buffer, aad: string) {
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, nonce);
  c.setAAD(Buffer.from(aad));
  const body = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  return { body, nonce };
}

function open(key: Buffer, body: Buffer, nonce: Buffer, aad: string): Buffer {
  const d = createDecipheriv("aes-256-gcm", key, nonce);
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(body.subarray(body.length - 16));
  return Buffer.concat([d.update(body.subarray(0, body.length - 16)), d.final()]);
}

/** Envelope-encrypt a value for the server's own use (ADR 0012 member credentials): a fresh data key wrapped by the installation key. */
export function sealForServer(ctx: Ctx, plain: string, aad: string) {
  const dataKey = randomBytes(32);
  const v = seal(dataKey, Buffer.from(plain), aad);
  const k = seal(installationKey(ctx), dataKey, `${aad}:key`);
  return { ciphertext: v.body, nonce: v.nonce, wrapped_key: k.body, key_nonce: k.nonce };
}

export function openForServer(ctx: Ctx, row: { ciphertext: Uint8Array; nonce: Uint8Array; wrapped_key: Uint8Array; key_nonce: Uint8Array }, aad: string): string {
  const dataKey = open(installationKey(ctx), Buffer.from(row.wrapped_key), Buffer.from(row.key_nonce), `${aad}:key`);
  return open(dataKey, Buffer.from(row.ciphertext), Buffer.from(row.nonce), aad).toString();
}

/** A secret's current value for the server itself (a database's admin password, ADR 0012); never sent to a client. */
export async function serverSecret(ctx: Ctx, name: string): Promise<string | null> {
  return (await valueWithVersion(ctx, name))?.value ?? null;
}

type Grant = "use" | "reveal" | "edit";

/** A secret grant held by an actor (its `role:` principals by the role it acts with) or a member. */
function holds(snap: Snapshot, who: string | Actor, name: string, g: Grant): boolean {
  const def = snap.secrets.get(name);
  return !!def && matches(snap, who, def.grants?.[g] ?? []);
}

/** Who may set a secret's value: a member in their own session (`ownSession`) holding its edit grant, or an admin. setSecret and the list's can.set. */
function maySetSecret(snap: Snapshot, actor: Actor, name: string): boolean {
  return ownSession(actor) && (adminActor(snap, actor) || holds(snap, actor, name, "edit"));
}

/** Who may reveal a value: a member in their own session (`ownSession`) holding its reveal grant. revealSecret and the list's can.reveal. */
function mayRevealSecret(snap: Snapshot, actor: Actor, name: string): boolean {
  return ownSession(actor) && holds(snap, actor, name, "reveal");
}

/** Who may read a secret's history: whoever may set or reveal it. secretEvents and the list's can.audit. */
function mayAuditSecret(snap: Snapshot, actor: Actor, name: string): boolean {
  return maySetSecret(snap, actor, name) || mayRevealSecret(snap, actor, name);
}

/** What in the configuration has the server itself use this secret (`serverSecret`), in words: what a cleared value breaks. */
function connectionsOf(snap: Snapshot, name: string): string[] {
  return [
    ...[...snap.databases.values()].filter((d) => [d.adminSecret, d.login?.secret, ...d.roles.map((r) => r.login?.secret)].includes(name)).map((d) => `database ${d.name}`),
    ...(snap.email?.secret === name ? ["email"] : []),
    ...[...snap.sso.values()].filter((p) => p.client_secret === name).map((p) => `sign-in with ${p.id}`),
    ...[...snap.runners.values()].filter((r) => r.secret === name).map((r) => `runner ${r.name}`),
    ...[...snap.connectors.values()].flatMap((c) => [
      ...(c.config_token === name ? [`${c.name} configuration token`] : []),
      ...[...c.apps.values()].filter((a) => a.secret === name).map((a) => `${c.name} app ${a.name}${c.config_token ? " (Mue then creates a second app for it)" : ""}`),
    ]),
  ];
}

/**
 * The secrets an actor holds a grant on (an administrator: all). An administrator's own session also gets each value
 * still stored under a name nothing defines (`defined: false`), to clear it before the name is defined again and its new
 * holders get it, and the connections that use each secret (`connections`; null for anyone else). Never a value.
 */
export async function listSecrets(ctx: Ctx, actor: Actor) {
  const snap = await active(ctx);
  const admin = adminActor(snap, actor), own = adminInOwnSession(snap, actor);
  const versions = await ctx.sql<{ name: string; version: number; created_at: Date }[]>`
    select distinct on (name) name, version, created_at from secret_values where retired_at is null or retired_at > now() order by name, version desc`;
  const defined = [...snap.secrets.entries()]
    .filter(([n]) => admin || (["use", "reveal", "edit"] as const).some((g) => holds(snap, actor, n, g)))
    .map(([name, d]) => {
      const v = versions.find((x) => x.name === name);
      return { name, defined: true, description: d.description ?? "", delivery: d.delivery ?? "env", var: d.var, agent_visible: d.agent_visible ?? false, script_env: d.script_env ?? false, set: !!v, version: v?.version ?? null, set_at: v?.created_at ?? null, grants: d.grants ?? {}, connections: own ? connectionsOf(snap, name) : null,
        can: { set: maySetSecret(snap, actor, name), reveal: mayRevealSecret(snap, actor, name), audit: mayAuditSecret(snap, actor, name) } };
    });
  const orphans = own ? versions.filter((v) => !snap.secrets.has(v.name)) : [];
  return [...defined, ...orphans.map((v) => ({
    name: v.name, defined: false, description: "", delivery: "", var: "", agent_visible: false, script_env: false, set: true, version: v.version, set_at: v.created_at, grants: {}, connections: [],
    can: { set: false, reveal: false, audit: true },
  }))];
}

export async function setSecret(ctx: Ctx, actor: Actor, name: string, value: string) {
  const snap = await active(ctx);
  if (!snap.secrets.has(name)) throw notFound("secret (define it in secrets.yaml first)");
  if (!maySetSecret(snap, actor, name)) throw forbidden("setting a value needs the secret's edit grant");
  if (!value) throw invalid("missing_value", "a secret needs a value");
  return storeValue(ctx, name, value, actor.memberId);
}

/**
 * The server keeps a value it was handed for a secret configuration names (a chat app's credentials after Slack
 * creates or installs it, a rotated token, ADR 0016): no member sets it, so `set_by` is empty and `via` says who did.
 */
export async function setServerSecret(ctx: Ctx, name: string, value: string, via: string) {
  if (!(await active(ctx)).secrets.has(name)) throw notFound("secret (define it in secrets.yaml first)");
  return storeValue(ctx, name, value, null, via);
}

async function storeValue(ctx: Ctx, name: string, value: string, setBy: string | null, via?: string) {
  const key = installationKey(ctx);
  const dataKey = randomBytes(32);
  return tx(ctx.sql, async (t) => {
    // A cleared value's rows may be gone (deleteSecret): the events keep the count, so a version names one value for good.
    const [r] = await t<{ v: number }[]>`
      select greatest((select max(version) from secret_values where name = ${name}),
                      (select max((payload->>'version')::int) from events where kind = 'secret.set' and payload->>'name' = ${name}), 0) + 1 v`;
    const version = r!.v;
    const value_ = seal(dataKey, Buffer.from(value), `${name}:${version}`);
    const wrapped = seal(key, dataKey, `${name}:${version}:key`);
    await t`insert into secret_values (name, version, ciphertext, nonce, wrapped_key, key_nonce, set_by)
            values (${name}, ${version}, ${value_.body}, ${value_.nonce}, ${wrapped.body}, ${wrapped.nonce}, ${setBy})`;
    // The previous value stays usable for a day (claims already holding it), then retires.
    await t`update secret_values set retired_at = now() + interval '1 day' where name = ${name} and version < ${version} and retired_at is null`;
    await emit(t, { kind: "secret.set", actor_id: setBy, ...(via ? { via } : {}), payload: { name, version } });
    return { name, version };
  });
}

/**
 * Clear a secret's value: nobody can reveal it and no run receives it any more (`set` is false). By whoever may set it;
 * an administrator also once its definition is gone. A version that was delivered to a run is kept, encrypted, for one
 * use: `scrubForClaim` still redacts it from what that run and its continuations write. While a claim that was offered
 * the secret has not ended, it may be receiving any version now, so every version is kept, delivered or not; they stay
 * after it ends, until a later value is cleared. Any other version is deleted. `kept` counts those kept.
 */
export async function deleteSecret(ctx: Ctx, actor: Actor, name: string): Promise<{ name: string; deleted: number; kept: number }> {
  const snap = await active(ctx);
  if (!snap.secrets.has(name) && !adminInOwnSession(snap, actor)) throw notFound("secret");
  if (!maySetSecret(snap, actor, name)) throw forbidden("clearing a value needs the secret's edit grant");
  return tx(ctx.sql, async (t) => {
    const live = await t<{ version: number }[]>`
      select version from secret_values where name = ${name} and (retired_at is null or retired_at > now()) for update`;
    if (!live.length) throw notFound("secret value");
    const deleted = await t`
      delete from secret_values v where name = ${name}
        and not exists (select 1 from events e where e.kind = 'secret.delivered' and e.payload->>'name' = v.name and coalesce((e.payload->>'version')::int, v.version) = v.version)
        and not exists (select 1 from claims c where c.status <> 'ended' and v.name = any(c.secrets))`;
    const kept = await t`update secret_values set retired_at = least(retired_at, now()) where name = ${name}`;
    await emit(t, { kind: "secret.deleted", actor_id: actor.memberId, payload: { name, version: Math.max(...live.map((r) => r.version)) } });
    return { name, deleted: deleted.count, kept: kept.count };
  });
}

/** What happened to a secret, newest first: who, when and which version, never a value. */
export async function secretEvents(ctx: Ctx, actor: Actor, name: string, o: { limit?: number } = {}) {
  const snap = await active(ctx);
  if (!snap.secrets.has(name) && !adminInOwnSession(snap, actor)) throw notFound("secret");
  if (!mayAuditSecret(snap, actor, name)) throw forbidden("a secret's history needs its edit or reveal grant");
  const rows = await ctx.sql<{ id: string; at: Date; kind: string; actor: string | null; via: string | null; version: number | null; host: string | null; host_name: string | null; reason: string | null }[]>`
    select e.id::text id, e.created_at at, e.kind, e.actor_id actor, e.via, (e.payload->>'version')::int version,
           coalesce(h.member_id, e.payload->>'host') host, h.name host_name, e.payload->>'reason' reason
    from events e left join hosts h on h.id = e.payload->>'host'
    where e.kind in ('secret.set', 'secret.revealed', 'secret.deleted', 'secret.delivered', 'secret.refused') and e.payload->>'name' = ${name}
    order by e.id desc limit ${o.limit ?? 50}`;
  const handle = (id: string | null) => id && (snap.members.get(id)?.handle ?? id);
  return rows.map(({ host_name, ...r }) => ({ ...r, id: Number(r.id), actor: handle(r.actor), host: host_name ?? handle(r.host) }));
}

async function valueWithVersion(ctx: Ctx, name: string): Promise<{ value: string; version: number } | null> {
  const [v] = await ctx.sql<{ version: number; ciphertext: Buffer; nonce: Buffer; wrapped_key: Buffer; key_nonce: Buffer }[]>`
    select version, ciphertext, nonce, wrapped_key, key_nonce from secret_values
    where name = ${name} and (retired_at is null or retired_at > now()) order by version desc limit 1`;
  if (!v) return null;
  const dataKey = open(installationKey(ctx), Buffer.from(v.wrapped_key), Buffer.from(v.key_nonce), `${name}:${v.version}:key`);
  return { value: open(dataKey, Buffer.from(v.ciphertext), Buffer.from(v.nonce), `${name}:${v.version}`).toString(), version: v.version };
}

async function valueOf(ctx: Ctx, name: string): Promise<string | null> {
  return (await valueWithVersion(ctx, name))?.value ?? null;
}

/** Every stored version of a secret, retired ones included: a value once delivered must stay redacted. */
async function allValues(ctx: Ctx, name: string): Promise<string[]> {
  const rows = await ctx.sql<{ version: number; ciphertext: Buffer; nonce: Buffer; wrapped_key: Buffer; key_nonce: Buffer }[]>`
    select version, ciphertext, nonce, wrapped_key, key_nonce from secret_values where name = ${name}`;
  const key = installationKey(ctx);
  return rows.map((v) => {
    const dataKey = open(key, Buffer.from(v.wrapped_key), Buffer.from(v.key_nonce), `${name}:${v.version}:key`);
    return open(dataKey, Buffer.from(v.ciphertext), Buffer.from(v.nonce), `${name}:${v.version}`).toString();
  });
}

/**
 * Replace any value of a secret this claim was given with [secret:<name>] before a claim write is
 * stored (messages, exits, transcripts): values never reach threads, events or transcripts through
 * the agent. The names are those offered to every claim in this claim's conversation (claims of the
 * thread that reported the same T3 conversation: a continued one re-uploads earlier claims' turns),
 * recorded at offer time, so a later repin or definition change cannot unredact them; the thread's
 * current pin is added as a floor (claims offered before the record existed). Every stored version
 * is redacted, not only the current one, because a transcript can carry turns from before a
 * rotation. Each value's JSON-escaped spelling is redacted too (a tool's output that is serialised
 * JSON); nothing else is decoded. Longer spellings go first so that one that is a substring of
 * another leaves nothing.
 */
export async function scrubForClaim(ctx: Ctx, claimId: string | undefined, text: string): Promise<string> {
  if (!claimId || !text) return text;
  return (await scrubberForClaim(ctx, claimId))(text);
}

/** `scrubForClaim` with the values loaded once, for scrubbing many strings (a transcript's JSON). */
export async function scrubberForClaim(ctx: Ctx, claimId: string): Promise<(text: string) => string> {
  const [c] = await ctx.sql<{ config_rev: string; channel_id: string; thread_id: string; t3_thread_id: string | null }[]>`
    select t.config_rev, c.channel_id, c.thread_id, c.t3_thread_id from claims c join threads t on t.id = c.thread_id where c.id = ${claimId}`;
  if (!c) return (text) => text;
  const given = await ctx.sql<{ name: string }[]>`
    select distinct unnest(secrets) name from claims
    where thread_id = ${c.thread_id} and (id = ${claimId} or (${c.t3_thread_id}::text is not null and t3_thread_id = ${c.t3_thread_id}))`;
  const pinned = (await snapshotFor(ctx, c.config_rev)).channels.get(c.channel_id)?.process.secrets ?? [];
  const names = new Set([...given.map((g) => g.name), ...pinned]);
  const values: { name: string; value: string }[] = [];
  for (const name of names) {
    for (const value of await allValues(ctx, name).catch(() => [])) {
      if (value.length < 4) continue;
      values.push({ name, value });
      const escaped = JSON.stringify(value).slice(1, -1);
      if (escaped !== value) values.push({ name, value: escaped });
    }
  }
  values.sort((a, b) => b.value.length - a.value.length);
  return (text) => {
    let out = text;
    for (const { name, value } of values) out = out.split(value).join(`[secret:${name}]`);
    return out;
  };
}

/**
 * Every string in a JSON value (keys too) through `scrub`: escaping cannot hide a value from it.
 * The one entry point for structured input: never scrub a serialisation and then re-parse it.
 */
export function scrubJson<T>(v: T, scrub: (s: string) => string): T {
  if (typeof v === "string") return scrub(v) as T;
  if (Array.isArray(v)) return v.map((x) => scrubJson(x, scrub)) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [scrub(k), scrubJson(x, scrub)])) as T;
  return v;
}

/** Audited plaintext for a holder of `reveal` (a person's session, never a claim token). */
export async function revealSecret(ctx: Ctx, actor: Actor, name: string) {
  const snap = await active(ctx);
  if (!mayRevealSecret(snap, actor, name)) throw forbidden("revealing needs the secret's reveal grant");
  const value = await valueOf(ctx, name);
  if (value === null) throw notFound("secret value");
  await tx(ctx.sql, (t) => emit(t, { kind: "secret.revealed", actor_id: actor.memberId, payload: { name } }));
  return { name, value };
}

export interface LiveClaim { id: string; status: string; member_id: string; kind: string; staged: boolean; staged_by: string | null; thread_id: string; channel_id: string; config_rev: string; trust: string }

/**
 * A claim its owning host may still act for: offered or active within its offer or lease, still the
 * thread's current claim, and its agent one current policy would still hand the channel to (grants,
 * sensitive allow-lists). Secrets and files (ADR 0011) both go through it. A claim that is not this
 * host's is not found; one that is no longer live is forbidden.
 */
export async function liveClaim(ctx: Ctx, hostId: string, claimId: string): Promise<LiveClaim> {
  const [c] = await ctx.sql<(LiveClaim & { host_id: string | null; live: boolean; holds: boolean; overridden: boolean; reroute_id: string | null })[]>`
    select c.id, c.status, c.host_id, c.member_id, c.reroute_id, c.kind, c.staged, c.staged_by, c.thread_id, c.channel_id, t.config_rev, t.trust,
           ((c.status = 'active' and c.lease_until > now()) or (c.status = 'offered' and c.offered_until > now())) live,
           t.claim_id is not distinct from c.id holds, t.run_override is not null overridden
    from claims c join threads t on t.id = c.thread_id where c.id = ${claimId}`;
  if (!c || c.host_id !== hostId) throw notFound("claim");
  if (!c.live || !c.holds) throw forbidden("only a live, leased claim acts for its thread");
  // `overridden` is the claim's own: nothing takes the override off a claimed thread, it is only noted as ended (ADR 0023).
  // Nor does a reroute set or lifted since end a claim (ADR 0023): its agent is judged under the one it was offered under.
  const { claimSnapshot } = await import("./reroute.ts");
  const snap = await claimSnapshot(ctx.sql, await active(ctx), c.channel_id, c.reroute_id);
  const { claimChannels } = await import("./work.ts");
  const stillEligible = await tx(ctx.sql, async (t) => (await claimChannels(t, snap, c, c.overridden)).some((ch) => ch.id === c.channel_id));
  if (!stillEligible) throw forbidden("this agent no longer qualifies for the claim's channel");
  const { host_id: _h, live: _l, holds: _o, overridden: _r, reroute_id: _i, ...out } = c;
  return out;
}

/**
 * Delivery to the owning host of a live claim. Effective =
 * the pinned process's request ∩ the channel's current access.secrets ∩ the claim's use grant (as its claim acts: an
 * owner's or admin's `role:` grants count only in a restricted channel, ADR 0013); env delivery also needs reveal, and
 * agent_visible (agents) or script_env (scripts).
 */
export async function deliverSecrets(ctx: Ctx, hostId: string, claimId: string) {
  // A lead's wake gets no secrets, whatever its channel's access.secrets (ADR 0009, I11).
  const [own] = await ctx.sql<{ kind: string }[]>`select kind from claims where id = ${claimId} and host_id = ${hostId}`;
  if (own?.kind === "lead") throw forbidden("a lead's wake gets no secrets");
  const c = await liveClaim(ctx, hostId, claimId);
  if (c.status !== "active") throw forbidden("secrets are delivered to live, leased claims only");
  const snap = await active(ctx);
  const pinned = await snapshotFor(ctx, c.config_rev);
  const requested = pinned.channels.get(c.channel_id)?.process.secrets ?? [];
  const allowed = snap.channels.get(c.channel_id)?.secretNames ?? [];
  const [off] = await ctx.sql`select 1 from members where id = ${c.member_id} and disabled_at is not null`;
  // The grants are judged as the claim acts (ADR 0013): an owner's or admin's `role:` grants count only in a restricted channel.
  const actor: Actor = { memberId: c.member_id, sessionKind: "claim", claimChannel: c.channel_id };
  const out: { name: string; var: string; value: string; version: number }[] = [];
  const refused: { name: string; reason: string }[] = [];
  for (const name of requested) {
    const def = snap.secrets.get(name);
    const why = !def ? "undefined"
      : def.delivery === "server" ? "the server's own (delivery: server)"
      : off ? "member suspended"
      // Scripts parse untrusted payloads with their own keys (webhook HMAC); model agents on untrusted input get none.
      : c.trust === "untrusted" && c.kind !== "script" ? "untrusted thread"
      : !allowed.includes(name) ? "not allowed in this channel"
      : !holds(snap, actor, name, "use") || !holds(snap, actor, name, "reveal") ? "env delivery needs use and reveal"
      : c.kind === "script" ? (def.script_env ? null : "script_env is off")
      : def.agent_visible ? null : "agent_visible is off";
    if (why) {
      refused.push({ name, reason: why });
      continue;
    }
    const v = await valueWithVersion(ctx, name);
    if (!v) refused.push({ name, reason: "no value set" });
    else out.push({ name, var: def!.var, value: v.value, version: v.version });
  }
  // One audit record per secret: delivered with its version, or refused with the reason.
  await tx(ctx.sql, async (t) => {
    for (const s of out) await emit(t, { kind: "secret.delivered", claim_id: c.id, thread_id: c.thread_id, actor_id: c.member_id, payload: { name: s.name, version: s.version, delivery: "env", host: hostId } });
    for (const r of refused) await emit(t, { kind: "secret.refused", claim_id: c.id, thread_id: c.thread_id, actor_id: c.member_id, payload: { name: r.name, reason: r.reason } });
  });
  return { secrets: out.map(({ version: _v, ...s }) => s), refused };
}
