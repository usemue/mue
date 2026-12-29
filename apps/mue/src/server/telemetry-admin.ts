// Telemetry administration (ADR 0018): projects, public keys and gates are installation admins' (plan "Who may do
// what"); the project list and drops are shown to those who may read a project's issues channel, for their projects.
import { stringify as toYaml } from "yaml";
import { adminActor, refuse, type Actor } from "../domain/access.ts";
import type { Snapshot } from "../domain/config.ts";
import { newId } from "../domain/ids.ts";
import { conflict, invalid, notFound } from "../domain/problem.ts";
import { hexId } from "../telemetry/normalize.ts";
import { defaultPolicy, type KeyKind } from "../telemetry/protocol.ts";
import { newSecret } from "../telemetry/sign.ts";
import { activeFor, createDraft, mergeDraft } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Tx } from "./db.ts";
import { forgetGates } from "./telemetry-ingest.ts";
import { EMIT_ATTEMPTS, projectAccess } from "./telemetry-issues.ts";

const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;

async function admin(ctx: Ctx, actor: Actor, what: string): Promise<Snapshot> {
  const snap = await activeFor(ctx, actor);
  if (!adminActor(snap, actor)) throw refuse(snap, actor, `${what} are installation admins'`);
  return snap;
}

/** A loopback host: a local Bun gate, plain HTTP. */
const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])(:\d{1,5})?$/i;
const HOST = /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:\d{1,5})?$/i;

/**
 * The gate's URL as the caller gave it: `gate_url` (`scheme://host[:port]`), or `gate_host` (shorthand for `https://`,
 * except a loopback host, which is a local Bun gate: `http://`). Undefined when neither is given.
 */
function givenGateUrl(body: Record<string, unknown>): string | undefined {
  const u = body["gate_url"];
  if (u !== undefined && u !== null && u !== "") {
    const m = typeof u === "string" ? /^(https?):\/\/([^/?#\s]+)\/?$/i.exec(u.trim()) : null;
    if (!m || !HOST.test(m[2]!)) throw invalid("bad_gate_url", "gate_url is scheme://host[:port] (http or https, no path)");
    return `${m[1]!.toLowerCase()}://${m[2]!.toLowerCase()}`;
  }
  const h = body["gate_host"];
  if (h !== undefined && h !== null && h !== "") {
    if (typeof h !== "string" || !HOST.test(h)) throw invalid("bad_gate_host", "gate_host is a host name, with an optional :port");
    return `${LOOPBACK.test(h) ? "http" : "https"}://${h.toLowerCase()}`;
  }
  return undefined;
}

/** The gate URL a DSN uses: the caller's, else the project's stored one, else `MUE_TELEMETRY_GATE_URL` / `_HOST`; null when none is known. */
function gateUrlFor(body: Record<string, unknown>, stored: string | null): string | null {
  const given = givenGateUrl(body);
  if (given) return given;
  if (stored) return stored;
  const env = process.env["MUE_TELEMETRY_GATE_URL"] || process.env["MUE_TELEMETRY_GATE_HOST"];
  if (!env) return null;
  return givenGateUrl(/^https?:\/\//i.test(env) ? { gate_url: env } : { gate_host: env }) ?? null;
}

/** The DSN for a key: the gate URL's scheme and host. With no gate URL known, a placeholder to fill in (`project-new`, `key-new` only). */
export const dsn = (key: string, gateUrl: string | null, num: number) => {
  const [scheme, host] = gateUrl ? gateUrl.split("://") as [string, string] : ["https", "<gate-host>"];
  return `${scheme}://${key}@${host}/${num}`;
};

function keyOptions(body: Record<string, unknown>): { allowed_origins: string[]; environment: string | null } {
  const origins = body["allowed_origins"] ?? [];
  if (!Array.isArray(origins) || origins.some((o) => typeof o !== "string" || !/^(\*|https?:\/\/[^\s/]+)$/.test(o))) {
    throw invalid("bad_origins", "allowed_origins is a list of origins (https://app.example.com) or *");
  }
  const env = body["environment"];
  if (env !== undefined && env !== null && (typeof env !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(env))) throw invalid("bad_environment", "environment is a short name (production, staging)");
  return { allowed_origins: origins as string[], environment: (env as string | undefined) ?? null };
}

async function insertKey(t: Tx, projectId: string, actor: Actor, o: { allowed_origins: string[]; environment: string | null }, kind: KeyKind = "public") {
  const [k] = await t<{ id: string; public_key: string; kind: KeyKind }[]>`
    insert into telemetry.keys (id, project_id, public_key, allowed_origins, environment, created_by, kind)
    values (${newId("ky")}, ${projectId}, ${kind === "flags_secret" ? `fs_${hexId(32)}` : hexId()}, ${o.allowed_origins}, ${o.environment}, ${actor.memberId}, ${kind})
    returning id, public_key, kind`;
  return k!;
}

/** A key's `.env` lines: a public key for bundles (Sentry and PostHog SDKs), or a flags secret for servers only. */
function envSnippet(key: { public_key: string; kind: KeyKind }, dsnUrl: string, gateUrl: string | null): string {
  if (key.kind === "flags_secret") return `# server-side only: local evaluation of flags; never put it in a bundle\nMUE_FLAGS_SECRET=${key.public_key}\nPOSTHOG_HOST=${gateUrl ?? "<gate-url>"}`;
  return `SENTRY_DSN=${dsnUrl}\nSENTRY_RELEASE=<version or git SHA>\nSENTRY_ENVIRONMENT=production\nPOSTHOG_HOST=${gateUrl ?? "<gate-url>"}\nPOSTHOG_KEY=${key.public_key}`;
}

/**
 * `mue telemetry project-new <slug> [--channel <issues channel>]`: the project row and its first key, and its policy file
 * (`telemetry/<slug>.yaml`, D11) written through a configuration draft merged in the same step: the rows are written in
 * the merge's transaction, so both land or neither. A policy file already there is kept.
 */
export async function projectNew(ctx: Ctx, actor: Actor, body: Record<string, unknown>) {
  const snap = await admin(ctx, actor, "telemetry projects");
  const slug = body["slug"];
  if (typeof slug !== "string" || !SLUG.test(slug)) throw invalid("bad_slug", "slug is lower-case letters, digits and dashes (at most 40)", { missing: typeof slug === "string" ? [] : ["slug"] });
  const title = typeof body["title"] === "string" && body["title"].trim() ? body["title"].trim().slice(0, 200) : slug;
  const channel = typeof body["channel"] === "string" && body["channel"] ? body["channel"].replace(/^[#/]+/, "") : null;
  const gateUrl = gateUrlFor(body, null);
  const keyOpts = keyOptions(body);
  const [taken] = await ctx.tsql`select 1 from telemetry.projects where slug = ${slug}`;
  if (taken) throw conflict("project_exists", `telemetry project ${slug} exists`);
  const path = `telemetry/${slug}.yaml`;
  const insert = async (t: Tx) => {
    const [p] = await t<{ id: string; num: number }[]>`
      insert into telemetry.projects (id, slug, title, created_by, gate_url) values (${newId("tp")}, ${slug}, ${title}, ${actor.memberId}, ${givenGateUrl(body) ?? null}) returning id, num`;
    return { project: p!, key: await insertKey(t, p!.id, actor, keyOpts) };
  };
  let made: Awaited<ReturnType<typeof insert>> | null = null;
  let rev: string | null = null;
  if (snap.files[path] !== undefined) {
    if (channel) throw conflict("policy_exists", `${path} exists: change its issues_channel there`);
    made = await tx(ctx.sql, insert);
  } else {
    const { slug: _, issues_channel: __, ...defaults } = defaultPolicy(slug);
    const text = toYaml({ ...(channel ? { issues_channel: channel } : {}), ...defaults });
    const d = await createDraft(ctx, actor, { [path]: text }, `Telemetry project ${slug}`, { [path]: "absent" });
    rev = (await mergeDraft(ctx, actor, d.id, d.version, d.diff_hash, async (t) => {
      made = await insert(t);
    })).rev;
  }
  const { project, key } = made!;
  const url = dsn(key.public_key, gateUrl, project.num);
  return {
    project: { id: project.id, num: project.num, slug, title, issues_channel: channel, gate_url: gateUrl }, key, dsn: url, policy: path, ...(rev ? { rev } : {}), gates: await servingGates(ctx, project.id),
    env: envSnippet(key, url, gateUrl),
  };
}

async function projectBySlug(ctx: Ctx, slug: string): Promise<{ id: string; num: number; slug: string; gate_url: string | null }> {
  const [p] = await ctx.tsql<{ id: string; num: number; slug: string; gate_url: string | null }[]>`
    select id, num, slug, gate_url from telemetry.projects where slug = ${slug} and archived_at is null`;
  if (!p) throw notFound("telemetry project");
  return p;
}

/**
 * The live gates that serve a project's keys, by scope (`all`: every project; `project`: scoped to it). A key no gate
 * serves is refused at every gate, so key-new and project-new say which gates take it, or that none does.
 */
async function servingGates(ctx: Ctx, projectId: string): Promise<{ id: string; scope: "all" | "project" }[]> {
  const rows = await ctx.tsql<{ id: string; all: boolean }[]>`
    select id, project_ids is null as all from telemetry.gates where revoked_at is null and (project_ids is null or ${projectId} = any(project_ids)) order by created_at`;
  return rows.map((r) => ({ id: r.id, scope: r.all ? "all" : "project" }));
}

/**
 * `mue telemetry key-new <slug>`: another public key (rotation, or one per surface with its own origins), or with
 * `--kind flags_secret` a server-only key for local evaluation of flags (shown once; refused on every capture route).
 */
export async function keyNew(ctx: Ctx, actor: Actor, slug: string, body: Record<string, unknown>) {
  await admin(ctx, actor, "telemetry keys");
  const p = await projectBySlug(ctx, slug);
  const kind = body["kind"] ?? "public";
  if (kind !== "public" && kind !== "flags_secret") throw invalid("bad_kind", "kind is public or flags_secret");
  const given = givenGateUrl(body);
  const gateUrl = gateUrlFor(body, p.gate_url);
  const key = await tx(ctx.tsql, async (t) => {
    // A URL given here is the project's from now on: every DSN printed for it uses it.
    if (given && given !== p.gate_url) await t`update telemetry.projects set gate_url = ${given} where id = ${p.id}`;
    return insertKey(t, p.id, actor, keyOptions(body), kind);
  });
  const url = dsn(key.public_key, gateUrl, p.num);
  return {
    project: p.slug, key, gate_url: gateUrl, ...(kind === "public" ? { dsn: url } : { shown_once: true }), env: envSnippet(key, url, gateUrl), gates: await servingGates(ctx, p.id),
  };
}

/** `mue telemetry key-revoke <key>`: by its public key or its ID. Gates stop taking it at their next config fetch (30 s). */
export async function keyRevoke(ctx: Ctx, actor: Actor, key: string) {
  await admin(ctx, actor, "telemetry keys");
  const [k] = await ctx.tsql<{ id: string }[]>`update telemetry.keys set revoked_at = now() where (public_key = ${key} or id = ${key}) and revoked_at is null returning id`;
  if (!k) throw notFound("key");
  return { id: k.id, revoked: true };
}

/**
 * `mue telemetry gate-new --project <slug>… | --all-projects`: a gate's identity and signing secret, shown once (Mue
 * keeps the secret to verify it). A gate writes to and is told about only its projects: a leaked gate secret reaches
 * those, not the installation. `--all-projects` (every project, present and future) is an explicit choice.
 */
export async function gateNew(ctx: Ctx, actor: Actor, body: Record<string, unknown> = {}) {
  await admin(ctx, actor, "telemetry gates");
  const all = body["all_projects"] === true;
  const slugs = body["projects"] ?? [];
  if (!Array.isArray(slugs) || slugs.some((x) => typeof x !== "string") || slugs.length > 100) throw invalid("bad_field", "projects is a list of telemetry project slugs");
  if (all === (slugs.length > 0)) throw invalid("gate_scope", "a gate names its projects (projects) or takes every project (all_projects), one of them", { missing: all ? [] : ["projects"] });
  let projectIds: string[] | null = null;
  if (!all) {
    const rows = await ctx.tsql<{ id: string; slug: string }[]>`select id, slug from telemetry.projects where slug = any(${slugs as string[]}) and archived_at is null`;
    const unknown = (slugs as string[]).filter((x) => !rows.some((r) => r.slug === x));
    if (unknown.length) throw notFound(`telemetry project ${unknown.join(", ")}`);
    projectIds = rows.map((r) => r.id).sort();
  }
  const id = newId("tg");
  const secret = newSecret();
  await ctx.tsql`insert into telemetry.gates (id, signing_secret, project_ids, created_by) values (${id}, ${secret.replace(/^whsec_/, "")}, ${projectIds}, ${actor.memberId})`;
  forgetGates(ctx);
  return { id, secret, projects: all ? "all" : [...(slugs as string[])].sort(), env: `MUE_GATE_UPSTREAM=${ctx.publicUrl}\nMUE_GATE_ID=${id}\nMUE_GATE_SECRET=${secret}` };
}

export async function gateRevoke(ctx: Ctx, actor: Actor, id: string) {
  await admin(ctx, actor, "telemetry gates");
  const [g] = await ctx.tsql`update telemetry.gates set revoked_at = now() where id = ${id} and revoked_at is null returning 1`;
  if (!g) throw notFound("gate");
  forgetGates(ctx);
  return { id, revoked: true };
}

/**
 * `mue telemetry gates`: registered gates, never their secrets, with their projects and what Mue last saw of each
 * (last request, version, last error: a gate refused after its secret was revoked shows here).
 */
export async function gates(ctx: Ctx, actor: Actor) {
  await admin(ctx, actor, "telemetry gates");
  const slugs = new Map((await ctx.tsql<{ id: string; slug: string }[]>`select id, slug from telemetry.projects`).map((p) => [p.id, p.slug]));
  const rows = await ctx.tsql<{
    id: string; project_ids: string[] | null; created_by: string | null; created_at: Date; revoked_at: Date | null; last_seen_at: Date | null; version: string | null; last_error: string | null; last_error_at: Date | null;
  }[]>`
    select id, project_ids, created_by, created_at, revoked_at, last_seen_at, version, last_error, last_error_at from telemetry.gates order by created_at desc`;
  return { gates: rows.map(({ project_ids, ...g }) => ({ ...g, projects: project_ids === null ? "all" : project_ids.map((x) => slugs.get(x) ?? x) })) };
}

/** `mue telemetry projects`: every project for admins; the projects whose issues channel the caller may read for others. */
export async function projects(ctx: Ctx, actor: Actor, body: Record<string, unknown> = {}) {
  const snap = await activeFor(ctx, actor);
  const rows = await ctx.tsql<{ id: string; num: number; slug: string; title: string; created_at: Date; gate_url: string | null }[]>`
    select id, num, slug, title, created_at, gate_url from telemetry.projects where archived_at is null order by num`;
  const keys = await ctx.tsql<{ id: string; project_id: string; public_key: string; allowed_origins: string[]; environment: string | null; created_at: Date; kind: KeyKind }[]>`
    select id, project_id, public_key, allowed_origins, environment, created_at, kind from telemetry.keys where revoked_at is null order by created_at`;
  return {
    projects: rows.filter((p) => projectAccess(snap, actor, p.slug).read).map(({ gate_url: stored, ...p }) => {
      // The stored gate URL (or the caller's `gate_host` / `gate_url`, or the server's default); never a placeholder:
      // with none known a key has no DSN to print.
      const gate_url = gateUrlFor(body, stored);
      return {
      ...p, gate_url, issues_channel: snap.telemetry.get(p.slug)?.issues_channel ?? null, policy: snap.files[`telemetry/${p.slug}.yaml`] !== undefined ? `telemetry/${p.slug}.yaml` : null,
      // A flags secret is never listed: shown once at key-new, like a gate secret.
      keys: keys.filter((k) => k.project_id === p.id).map(({ project_id: _, ...k }) => (k.kind === "flags_secret"
        ? { ...k, public_key: `${k.public_key.slice(0, 6)}…`, dsn: null }
        : { ...k, dsn: gate_url ? dsn(k.public_key, gate_url, p.num) : null })),
      };
    }),
  };
}

/** Stuck transitions `drops` lists. */
export const STUCK_SHOWN = 50;

/** `mue telemetry drops`: what was dropped and why, by hour (`--project`, `--hours`, default 24); unknown projects' rows to admins. */
export async function drops(ctx: Ctx, actor: Actor, q: Record<string, string>) {
  const snap = await activeFor(ctx, actor);
  const hours = q["hours"] === undefined || q["hours"] === "" ? 24 : Number(q["hours"]);
  if (!Number.isSafeInteger(hours) || hours < 1 || hours > 24 * 90) throw invalid("bad_hours", "hours is a whole number from 1 to 2160");
  const all = await ctx.tsql<{ id: string; slug: string }[]>`select id, slug from telemetry.projects`;
  const slugs = new Map(all.filter((p) => projectAccess(snap, actor, p.slug).read).map((p) => [p.id, p.slug]));
  if (adminActor(snap, actor)) slugs.set("unknown", "(unknown project)");
  if (q["project"]) {
    const id = [...slugs].find(([, s]) => s === q["project"])?.[0];
    if (!id) throw notFound("telemetry project");
    for (const k of [...slugs.keys()]) if (k !== id) slugs.delete(k);
  }
  const rows = await ctx.tsql<{ project_id: string; hour: Date; category: string; reason: string; source: string; count: string }[]>`
    select project_id, hour, category, reason, source, count from telemetry.ingest_drops
    where project_id = any(${[...slugs.keys()]}) and hour >= date_trunc('hour', now()) - make_interval(hours => ${hours - 1})
    order by hour desc, project_id, source, category, reason`;
  // Transitions with no thread yet: given up on (EMIT_ATTEMPTS failures), or backing off after transient ones (`retries`).
  const stuck = await ctx.tsql<{ id: string; issue_id: string; kind: string; attempts: number; retries: number; next_attempt_at: Date | null; last_error: string | null; at: Date; project_id: string }[]>`
    select t.id, t.issue_id, t.kind, t.attempts, t.retries, t.next_attempt_at, t.last_error, t.at, i.project_id from telemetry.error_issue_transitions t join telemetry.error_issues i on i.id = t.issue_id
    where t.emitted_at is null and (t.attempts >= ${EMIT_ATTEMPTS} or t.retries > 0) and i.project_id = any(${[...slugs.keys()]})
    order by (t.attempts >= ${EMIT_ATTEMPTS}) desc, t.id desc limit ${STUCK_SHOWN + 1}`;
  // The leader's jobs (installation-wide): admins only.
  // `overdue`: no success for 5 minutes (a job failing, or one that stopped running: no leader, a stuck run), first.
  const jobs = adminActor(snap, actor) ? await ctx.tsql<{ name: string; last_ok_at: Date | null; last_failed_at: Date | null; failures: number; last_error: string | null; overdue: boolean }[]>`
    select name, last_ok_at, last_failed_at, failures, last_error, coalesce(last_ok_at < now() - interval '5 minutes', true) as overdue
    from telemetry.leader_jobs order by 6 desc, failures desc, name` : [];
  return {
    drops: rows.map(({ project_id, count, ...r }) => ({ project: slugs.get(project_id)!, ...r, count: Number(count) })),
    /** Each leader job's health (admins): consecutive `failures` since `last_ok_at`, the last error, `overdue` first. */
    jobs: [...jobs],
    // Given-up rows first (they need an operator), then the newest backing off; `stuck_more`: past the first STUCK_SHOWN.
    stuck: stuck.slice(0, STUCK_SHOWN).map(({ project_id, ...t }) => ({ project: slugs.get(project_id)!, ...t, id: String(t.id), retrying: t.attempts < EMIT_ATTEMPTS })),
    stuck_more: stuck.length > STUCK_SHOWN,
  };
}
