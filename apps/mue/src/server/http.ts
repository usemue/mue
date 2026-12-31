// HTTP: routes exist only as rows of schema/routes.ts; errors are problem+json; mutations
// take an Idempotency-Key, scoped per member.
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { UpgradeWebSocket } from "hono/ws";
import { adminActor, can, canEditPath, canReadPath, canWriteDoc, refuse, visible, type Actor } from "../domain/access.ts";
import { canonical, compile, type Snapshot } from "../domain/config.ts";
import { parse as parseYaml } from "../domain/config-yaml.ts";
import type { ExitRequest } from "../domain/exits.ts";
import { newId, sha256 } from "../domain/ids.ts";
import { conflict, forbidden, invalid, notFound, Problem } from "../domain/problem.ts";
import { advertisedEnvironments } from "../domain/environment-advert.ts";
import { advertRuns } from "../domain/run-key.ts";
import { WRAPPER_ADAPTERS } from "../domain/runs.ts";
import type { LeadRunSpec } from "../schema/config.ts";
import { ROUTES, type RouteId } from "../schema/routes.ts";
import { agentSession, authenticate, BROWSER_SECONDS, issueLoginCode, issueTicketAs, redeem, redeemCode, revokeSession, type AuthedSession } from "./auth.ts";
import {
  active, activeFor, adaptersDraft, applyChanges, checkScheduleOwners, closeDraft, configActor, createDraft, draftBase, draftPreview, getDraft, mergeDraft, moveDraft, ownerRunWarnings, proposeDraft, readableConfig, revisionNumber, routeWarnings, sentChanges, snapshotFor, unnamedRuns, updateDraft, validateBundle, type DraftRow,
  type Changes, type Expect,
} from "./config.ts";
import type { Ctx } from "./context.ts";
import { cutsSessions, type Tailer, type TailEvent } from "./events.ts";
import { doctor, kill, kills, lift, why } from "./ops.ts";
import { safePath } from "./git.ts";
import * as contactChanges from "./contact-changes.ts";
import * as contacts from "./contacts.ts";
import * as proposals from "./proposals.ts";
import * as content from "./content.ts";
import * as docVerbs from "./doc-verbs.ts";
import { readReceipt, writeIdOf } from "./doc-receipts.ts";
import * as leadsAdmin from "./leads-admin.ts";
import * as files from "./files.ts";
import * as sourcemaps from "./telemetry-sourcemaps.ts";
import { createHook, inbound, inboundOpen, listHooks, revokeHook } from "./hooks.ts";
import * as email from "./email.ts";
import { runSchedule } from "./schedule.ts";
import { tagThread } from "./tags.ts";
import * as connect from "./agent-connect.ts";
import * as hosting from "./hosting.ts";
import * as own from "./own-agents.ts";
import * as people from "./people.ts";
import * as fleet from "./fleet.ts";
import { clearHolds } from "./holds.ts";
import { agentGuide, cliOnboarding, hostOnboarding, installationPage, installationSkill } from "./install.ts";
import { releaseCache, releaseHeaders, SKILL_FILE, type ServerRelease } from "./release.ts";
import * as passkeys from "./passkeys.ts";
import * as sso from "./sso.ts";
import * as signups from "./signups.ts";
import * as previews from "./previews.ts";
import * as runners from "./runners/admin.ts";
import type { Tunnels } from "./preview-gateway.ts";
import { isPreviewId, OFF_REASON } from "../domain/previews.ts";
import type { ServerWebSocket } from "bun";
import { getTranscript, listRuns, putTranscript } from "./transcripts.ts";
import { experimentReport, pinArm } from "./experiments.ts";
import { deleteSecret, deliverSecrets, listSecrets, revealSecret, secretEvents, setSecret } from "./secrets.ts";
import * as dbs from "./databases.ts";
import * as v from "./views.ts";
import { overrideRun, type OverrideInput } from "./override.ts";
import { liftReroute, listReroutes, rerouteOptions, setReroute } from "./reroute.ts";
import * as w from "./work.ts";
import * as swarm from "./swarm-core.ts";
import * as board from "./swarm-board.ts";
import * as spend from "./swarm-spend.ts";
import { tx } from "./db.ts";
import { actInWake } from "./leadlane.ts";
import type { SlackAdapter } from "../connectors/slack/adapter.ts";
import { listConnectors, type ConnectorCore } from "./connectors.ts";
import * as links from "./connector-links.ts";
import { stringify as toYaml } from "yaml";
import { GATE_CONFIG_PATH, INGEST_PATH, MAX_BATCH_BYTES } from "../telemetry/protocol.ts";
import { gateConfig, gateFor, gateOf, ingest, noteGate, verifyGate, type GateRow } from "./telemetry-ingest.ts";
import * as tel from "./telemetry-issues.ts";
import * as telAdmin from "./telemetry-admin.ts";
import * as telP2 from "./telemetry-p2.ts";
import type { Client as TelemetryClient, Trace } from "../sdk/telemetry.ts";
import type { SelfMetrics } from "./telemetry-self-metrics.ts";

/**
 * Mue's own telemetry (ADR 0018, D13), when `MUE_TELEMETRY_DSN` is set: the client reporting this server's unhandled
 * 500s, and the public DSN, release and environment the web initialises its own client with (from `me`).
 */
export interface SelfTelemetry {
  client: TelemetryClient;
  dsn: string;
  release: string;
  environment: string;
}

type Handler = (h: {
  c: Context;
  session: AuthedSession | null;
  actor: Actor;
  p: Record<string, string>;
  q: Record<string, string>;
  body: Record<string, unknown>;
}) => Promise<unknown>;

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const strings = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.map(String) : undefined);
// The Docs verbs (doc-verbs.ts): which document, the files' base revisions, the lane write's ID.
const docTarget = (body: Record<string, unknown>) => ({ ...(str(body["id"]) ? { id: str(body["id"])! } : { path: str(body["path"]) ?? "" }), ...(str(body["base_rev"]) ? { base_rev: str(body["base_rev"])! } : {}) });
const bases = (body: Record<string, unknown>) => ({
  ...(body["bases"] && typeof body["bases"] === "object" ? { bases: body["bases"] as Record<string, unknown> } : {}),
  ...(body["seen"] && typeof body["seen"] === "object" ? { seen: body["seen"] as Record<string, unknown> } : {}),
  ...(Array.isArray(body["scope"]) ? { scope: (body["scope"] as unknown[]).map(String) } : {}),
});
const writeId = (body: Record<string, unknown>) => {
  const id = writeIdOf(body["write_id"]);
  return id ? { write_id: id } : {};
};
function pageOp(v: unknown): docVerbs.PageOp {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const file = () => {
    if (typeof o["file"] !== "string" || !o["file"]) throw invalid("missing_field", "this page operation names its page (file)", { missing: ["op.file"] });
    return o["file"];
  };
  const anchor = (k: string) => (typeof o[k] === "string" && o[k] ? (o[k] as string) : null);
  switch (o["kind"]) {
    case "add": return { op: "add", title: str(o["title"]) ?? "", ...(str(o["body"]) !== undefined ? { body: str(o["body"])! } : {}), parent: anchor("parent"), after: anchor("after") };
    case "rename": return { op: "rename", file: file(), title: str(o["title"]) ?? "" };
    case "move": {
      const f = file();
      for (const k of ["before", "after", "into"] as const) if (anchor(k)) return { op: "move", file: f, [k]: anchor(k)! } as docVerbs.PageOp;
      throw invalid("missing_field", "a move names where the page goes: before, after or into another page", { missing: ["op.before"] });
    }
    case "delete": return { op: "delete", file: file() };
    default: throw invalid("bad_op", "op.kind is add, rename, move or delete");
  }
}
const need = (body: Record<string, unknown>, k: string): string => {
  const x = body[k];
  if (typeof x !== "string" || !x) throw invalid("missing_field", `${k} is required`, { missing: [k] });
  return x;
};

/** An optional text field: absent or null, else non-blank text (anything else is a 422, never silently dropped). */
const optText = (body: Record<string, unknown>, k: string): string | null => {
  const x = body[k];
  if (x === undefined || x === null) return null;
  if (typeof x !== "string" || !x.trim()) throw invalid("bad_field", `${k}, when given, is non-blank text`, { invalid: [{ path: k, message: `got ${JSON.stringify(x)}` }] });
  return x;
};

/** A list of IDs in a body: anything that is not text is dropped. */
const idsOf = (body: Record<string, unknown>, k: string): string[] =>
  Array.isArray(body[k]) ? (body[k] as unknown[]).filter((x): x is string => typeof x === "string") : [];

/** A wrapper's free disk (`disk` on host.hello and host.heartbeat): absent or null, else whole byte counts, free at most total. */
const diskOf = (body: Record<string, unknown>): w.HostDisk | null => {
  const x = body["disk"];
  if (x === undefined || x === null) return null;
  const bytes = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  const d = (typeof x === "object" && !Array.isArray(x) ? x : {}) as Record<string, unknown>;
  const free = d["free_bytes"];
  const total = d["total_bytes"];
  if (!bytes(free) || !bytes(total) || free > total) {
    throw invalid("bad_field", "disk, when given, is { free_bytes, total_bytes }: whole byte counts, free at most total", { invalid: [{ path: "disk", message: `got ${JSON.stringify(x)}` }] });
  }
  return { free_bytes: free, total_bytes: total };
};

/** The most claims one wrapper advertises it runs at once: more is counted as this (the fleet's classes stop at 99). */
const MAX_CAPACITY = 100;
/** `capacity` on host.hello: absent or null is 1, else a whole number of at least 1 (more than MAX_CAPACITY counts as it). */
const capacityOf = (body: Record<string, unknown>): number => {
  const x = body["capacity"];
  if (x === undefined || x === null) return 1;
  if (typeof x !== "number" || !Number.isInteger(x) || x < 1) {
    throw invalid("bad_field", "capacity, when given, is a whole number of at least 1", { invalid: [{ path: "capacity", message: `got ${typeof x === "number" ? String(x) : JSON.stringify(x)}` }] });
  }
  return Math.min(x, MAX_CAPACITY);
};

/** The longest `host.offer` waits for work. */
const OFFER_WAIT_MS = 25_000;
/** How long `host.offer` may wait for work: `wait_ms` when it is a finite number, clamped to 0–25 s; else 25 s. */
export const waitOf = (body: Record<string, unknown>): number => {
  const x = body["wait_ms"];
  return typeof x === "number" && Number.isFinite(x) ? Math.min(Math.max(x, 0), OFFER_WAIT_MS) : OFFER_WAIT_MS;
};

/** The most claims one heartbeat reports: each is its own transaction. Well above any wrapper's capacity and lead wakes. */
const MAX_BEAT_CLAIMS = 500;
/** `claims` on host.heartbeat: absent or null is none, else at most MAX_BEAT_CLAIMS well-formed entries (anything else is a 422). */
const beatClaimsOf = (body: Record<string, unknown>): w.HeartbeatClaim[] => {
  const x = body["claims"];
  if (x === undefined || x === null) return [];
  const bad = (path: string, got: unknown) =>
    invalid("bad_field", `claims is a list of at most ${MAX_BEAT_CLAIMS} { claim_id, status?, ack_message_id?, usage_delta?, usage_seq? }`, { invalid: [{ path, message: `got ${JSON.stringify(got)?.slice(0, 200)}` }] });
  if (!Array.isArray(x) || x.length > MAX_BEAT_CLAIMS) throw bad("claims", Array.isArray(x) ? `${x.length} entries` : x);
  const optOf = (o: Record<string, unknown>, k: string, ok: (v: unknown) => boolean) => o[k] === undefined || ok(o[k]);
  for (const [i, c] of x.entries()) {
    const o = (typeof c === "object" && c !== null && !Array.isArray(c) ? c : null) as Record<string, unknown> | null;
    if (!o || typeof o["claim_id"] !== "string" || !o["claim_id"].trim()
      || !optOf(o, "status", (v) => typeof v === "string")
      || !optOf(o, "ack_message_id", (v) => v === null || typeof v === "string")
      || !optOf(o, "usage_delta", (v) => typeof v === "number")
      || !optOf(o, "usage_seq", (v) => typeof v === "number")) throw bad(`claims.${i}`, c);
  }
  return x as w.HeartbeatClaim[];
};

/**
 * `tracked` on host.offer: the claims the wrapper still runs, ended ones winding down included (hard_concurrency counts
 * them). Absent or null is none, else at most MAX_BEAT_CLAIMS claim IDs (anything else is a 422).
 */
const trackedOf = (body: Record<string, unknown>): string[] => {
  const x = body["tracked"];
  if (x === undefined || x === null) return [];
  if (!Array.isArray(x) || x.length > MAX_BEAT_CLAIMS || !x.every((v) => typeof v === "string")) {
    throw invalid("bad_field", `tracked is a list of at most ${MAX_BEAT_CLAIMS} claim IDs`, { invalid: [{ path: "tracked", message: `got ${JSON.stringify(x)?.slice(0, 200)}` }] });
  }
  return x;
};

/** The most a JSON route anyone may call without signing in reads. */
const MAX_PUBLIC_BODY = 256 * 1024;
/** The most any other JSON route reads (a full transcript is the largest): what Bun allows a body that declares its length. */
const MAX_BODY = 128 * 1024 * 1024;

/** A request's body as text, refused with 413 once it passes `max`, whether or not it declared its length. */
const textOf = async (c: Context, max: number): Promise<string> =>
  new TextDecoder().decode(await files.readCapped(c.req.raw.body, c.req.header("content-length"), max));

/** Whether a browser sent this request from a page of this server: its `Origin` names the host it asked for. */
const sameOrigin = (c: Context): boolean => {
  const origin = c.req.header("origin") ?? "";
  return URL.canParse(origin) && [c.req.header("host"), c.req.header("x-forwarded-host")].includes(new URL(origin).host);
};

/**
 * What a page of this server may load and who may frame it: only its own files, `reports` (where the web sends its own
 * telemetry) and `data:` images, framed by nobody. Live previews are served on their own domain by the gateway, without it.
 */
const pagePolicy = (reports: string, inlineStyles: boolean): string =>
  `default-src 'none'; script-src 'self'; style-src 'self'${inlineStyles ? " 'unsafe-inline'" : ""}; img-src 'self' data:; font-src 'self'; connect-src 'self'${reports}; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;

/** A lead-template field: absent leaves it, text sets it, null clears it where `clears`; anything else is a 422, never coerced. */
function field(body: Record<string, unknown>, k: string): string | undefined;
function field(body: Record<string, unknown>, k: string, clears: true): string | null | undefined;
function field(body: Record<string, unknown>, k: string, clears = false): string | null | undefined {
  const x = body[k];
  if (x === undefined || typeof x === "string" || (clears && x === null)) return x as string | null | undefined;
  throw invalid("bad_field", `${k}, when given, is text${clears ? ", or null to clear" : ""}`, { invalid: [{ path: k, message: `got ${JSON.stringify(x)}` }] });
}

/** A lead template's `run`: absent leaves it, null clears it, a map sets it (the configuration checks it). */
const runField = (body: Record<string, unknown>): { run?: LeadRunSpec | null } => {
  const x = body["run"];
  if (x === undefined) return {};
  if (x !== null && (typeof x !== "object" || Array.isArray(x))) throw invalid("bad_field", "run, when given, is a map (adapter, provider, model, effort, workspace), or null to clear", { invalid: [{ path: "run", message: `got ${JSON.stringify(x)}` }] });
  return { run: x as LeadRunSpec | null };
};

/** `projects` on a new thread: absent or null (no tags), else a list of project slugs; anything else is a 422. */
const projectsOf = (raw: unknown): string[] => {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string")) throw invalid("bad_projects", "projects is a list of project slugs", { invalid: [{ path: "projects", message: `got ${JSON.stringify(raw)}` }] });
  return raw as string[];
};

/** A list's `limit` query parameter: absent, or a whole number from 1 to 100 (anything else is a 422, not a 500). */
const limitOf = (q: Record<string, string>): { limit?: number } => {
  const raw = q["limit"];
  if (raw === undefined || raw === "") return {};
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < 1 || n > 100) throw invalid("bad_limit", "limit is a whole number from 1 to 100", { invalid: [{ path: "limit", message: `got ${JSON.stringify(raw)}` }] });
  return { limit: n };
};

/** The preview a signed-out browser was on its way to; only `/login` gets it. */
const NEXT_PREVIEW = "mue_next_preview";

export function buildApp(ctx: Ctx, opts: { tailer?: Tailer; upgradeWebSocket?: UpgradeWebSocket; webDir?: string; connectors?: ConnectorCore; slack?: SlackAdapter; telemetry?: SelfTelemetry; metrics?: SelfMetrics; release?: () => Promise<ServerRelease>; tunnels?: Tunnels } = {}) {
  // What this server runs (src/server/release.ts): on every /v1 answer's headers and in host.hello.
  const release = opts.release ?? releaseCache();
  const waiters = new Set<() => void>();
  let wakes = 0;
  const prevWake = ctx.wake;
  ctx.wake = (reason) => {
    prevWake(reason);
    wakes++;
    for (const f of waiters) f();
    waiters.clear();
  };
  const waitWake = (ms: number) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        waiters.delete(done);
        resolve();
      }, ms);
      waiters.add(done);
    });

  // A wrapper's session acts as its agent member (ADR 0002) and names its own `hosts` row (ADR 0014).
  const hostRef = (s: AuthedSession | null): w.HostRef => {
    if (!s || s.kind !== "host") throw forbidden("host token required");
    return { memberId: s.actor.memberId, hostId: s.hostId ?? s.actor.memberId };
  };
  const hostOf = (s: AuthedSession | null): string => hostRef(s).hostId;
  // Leads' wakes and the agent's lead session belong to its permanent wrapper: an ephemeral one never takes them.
  const takesLeads = async (host: w.HostRef): Promise<void> => {
    const [h] = await ctx.sql<{ leads: boolean }[]>`select leads from hosts where id = ${host.hostId}`;
    if (!h?.leads) throw new Problem(403, "ephemeral_wrapper", "An ephemeral wrapper never takes leads' wakes or its agent's lead session (ADR 0014)");
  };

  const H: Record<RouteId, Handler> = {
    // The web's bootstrap: with Mue's own telemetry on, the public DSN (public by design; never the gate's secret or URL).
    me: async ({ actor }) => {
      const t = opts.telemetry;
      return { ...(await v.me(ctx, actor)), ...(t ? { telemetry: { dsn: t.dsn, release: t.release, environment: t.environment } } : {}) };
    },
    "channels.list": ({ actor }) => v.listChannels(ctx, actor),
    "channels.flow": ({ actor }) => v.channelFlow(ctx, actor),
    "channels.threads": ({ actor, p, q }) => v.channelThreads(ctx, actor, p["id"]!, { ...(q["state"] ? { state: q["state"] } : {}), ...limitOf(q), ...(q["before"] ? { before: q["before"] } : {}) }),
    "threads.post": async ({ actor, p, body }) => {
      const th = await w.postRoot(ctx, actor, p["id"]!, { title: need(body, "title"), body: str(body["body"]) ?? "", priority: (body["priority"] as number | undefined) ?? null, prio: (body["prio"] as number | undefined) ?? null, files: files.fileIds(body["files"]), projects: projectsOf(body["projects"]) });
      return { id: th.id, state: th.state, channel_id: th.channel_id };
    },
    "threads.get": ({ actor, p, q }) => v.threadDetail(ctx, actor, p["id"]!, q["before"], q["since"]),
    "threads.failed": ({ actor, q }) => v.failedThreads(ctx, actor, limitOf(q)),
    "threads.byref": ({ actor, q }) => v.threadsByRef(ctx, actor, q["ref"] ?? ""),
    "threads.exits": async ({ actor, p }) => {
      const d = await v.threadDetail(ctx, actor, p["id"]!);
      return { thread: d.thread.id, state: d.thread.state, exits: d.exits, help: d.exits_help };
    },
    "threads.reply": ({ actor, p, body }) => {
      const ids = files.fileIds(body["files"]);
      return w.reply(ctx, actor, p["id"]!, ids.length ? str(body["body"]) ?? "" : need(body, "body"), body["resume"] === true, ids);
    },
    "threads.rename": async ({ actor, p, body }) => {
      await w.renameThread(ctx, actor, p["id"]!, need(body, "title"));
      return {};
    },
    "messages.edit": async ({ actor, p, body }) => {
      await w.editMessage(ctx, actor, p["id"]!, need(body, "body"));
      return {};
    },
    "threads.claim": ({ actor, p }) => w.claim(ctx, actor, p["id"]!),
    "threads.release": async ({ actor, p }) => {
      await w.release(ctx, actor, p["id"]!);
      return { state: "ready" };
    },
    "threads.exit": ({ actor, p, body }) => w.exitThread(ctx, actor, p["id"]!, body as unknown as ExitRequest),
    "threads.ready": ({ actor, p }) => w.threadVerb(ctx, actor, p["id"]!, "ready"),
    "threads.reopen": ({ actor, p }) => w.threadVerb(ctx, actor, p["id"]!, "reopen"),
    "threads.retry": ({ actor, p, body }) => w.threadVerb(ctx, actor, p["id"]!, "retry", { repin: body["repin"] === true }),
    "threads.repin": ({ actor, p }) => w.threadVerb(ctx, actor, p["id"]!, "repin"),
    "threads.rework": ({ actor, p, body }) => w.rework(ctx, actor, p["id"]!, str(body["body"]) ?? ""),
    "threads.cancel": ({ actor, p, body }) => w.threadVerb(ctx, actor, p["id"]!, "cancel", { cascade: body["cascade"] === true, ...(str(body["reason"]) ? { reason: str(body["reason"])! } : {}) }),
    "threads.fail": ({ actor, p, body }) => w.threadVerb(ctx, actor, p["id"]!, "fail", { reason: need(body, "reason") }),
    "threads.owner": ({ actor, p, body }) => w.handOff(ctx, actor, p["id"]!, { to: need(body, "to") }),
    "threads.priority": ({ actor, p, body }) => w.threadVerb(ctx, actor, p["id"]!, "priority", { priority: body["priority"] === null ? null : Number(body["priority"]) }),
    "threads.waive": ({ actor, p, body }) => w.threadVerb(ctx, actor, p["id"]!, "waive", { depends_on: need(body, "depends_on") }),
    "threads.ref": async ({ actor, p, body }) => {
      await w.setRef(ctx, actor, p["id"]!, need(body, "key"), need(body, "value"));
      return {};
    },
    "threads.tag": ({ actor, p }) => tagThread(ctx, actor, p["id"]!, p["project"]!),
    "threads.untag": ({ actor, p }) => tagThread(ctx, actor, p["id"]!, p["project"]!, true),
    "threads.follow": async ({ actor, p }) => {
      const snap = await active(ctx);
      const th = await w.getThread(ctx.sql, p["id"]!);
      w.channelOf(snap, actor, th);
      await tx(ctx.sql, (t) => w.follow(t, actor.memberId, th.id));
      return { following: true };
    },
    "threads.unfollow": async ({ actor, p }) => {
      await ctx.sql`delete from follows where member_id = ${actor.memberId} and thread_id = ${p["id"]!}`;
      return { following: false };
    },
    "threads.why": ({ actor, p }) => why(ctx, actor, p["id"]!),
    queue: ({ actor, q }) => v.queue(ctx, actor, q["member"]),
    "needs-me": ({ actor, q }) => (q["count"] === "1" || q["count"] === "true" ? v.needsMeCount(ctx, actor) : v.needsMe(ctx, actor)),
    "asks.answer": async ({ actor, p, body }) => {
      const qid = p["id"]!;
      const [q] = await ctx.sql<{ action: { type?: string; draft_id?: string; version?: number; diff_hash?: string } | null }[]>`select action from questions where id = ${qid}`;
      if (q?.action?.type === "config.merge" && body["answer"] === "approve") {
        const res = await mergeDraft(ctx, actor, q.action.draft_id!, Number(q.action.version), q.action.diff_hash!);
        return { applied: res.rev, ...(res.warnings ? { warnings: res.warnings } : {}) };
      }
      return w.answerAsk(ctx, actor, qid, need(body, "answer"));
    },
    search: ({ actor, q }) => v.search(ctx, actor, q["q"] ?? ""),
    members: ({ actor }) => v.members(ctx, actor),
    "config.get": async ({ actor }) => {
      const snap = await active(ctx);
      // `unnamed_runs`: what `config.adapters` would still name (ADR 0023), for those who may.
      const unnamed = adminActor(snap, actor) ? unnamedRuns(snap) : 0;
      return { rev: snap.rev, number: await revisionNumber(ctx.sql, snap.rev), files: Object.keys(snap.files).filter((f) => readableConfig(snap, actor, f)).sort(), ...(unnamed ? { unnamed_runs: unnamed } : {}) };
    },
    "config.file": async ({ actor, q }) => {
      // Read access is always decided by the current policy, also for older revisions (readableConfig's `at`).
      const current = await active(ctx);
      const snap = q["rev"] ? await snapshotFor(ctx, q["rev"]) : current;
      const path = q["path"] ?? "";
      const text = snap.files[path];
      if (text === undefined || !readableConfig(current, actor, path, snap)) throw notFound("file");
      return { path, rev: snap.rev, text };
    },
    // The newest 50 revisions, or (`before=<number>`) the 50 before that number: every retained revision can be paged to.
    "config.revisions": async ({ q }) => {
      const raw = q["before"];
      // `rule` and `requested_by` (a handle): a revision Mue made itself (ADR 0027), which has no actor.
      const { members } = await active(ctx);
      const named = (rows: { requested_by: string | null }[]) => rows.map((r) => ({ ...r, requested_by: r.requested_by && (members.get(r.requested_by)?.handle ?? r.requested_by) }));
      if (raw === undefined) return named(await ctx.sql`select id, number, parent_id, actor_id, draft_id, rule, requested_by, created_at, export_status from config_revisions order by number desc limit 50`);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw invalid("bad_field", "before is a revision number", { invalid: [{ path: "before", message: `got ${JSON.stringify(raw)}` }] });
      return named(await ctx.sql`select id, number, parent_id, actor_id, draft_id, rule, requested_by, created_at, export_status from config_revisions where number < ${Number(raw)} order by number desc limit 50`);
    },
    "config.validate": async ({ actor, body }) => {
      const snap = await active(ctx);
      const changes = sentChanges(body["files"]);
      const files = { ...snap.files };
      for (const [k, val] of Object.entries(changes)) if (val === null) delete files[k]; else files[k] = val;
      const next = validateBundle(files, { prior: snap, reader: { snap, actor, changes } });
      await checkScheduleOwners(ctx.sql, snap, next);
      const warnings = [...ownerRunWarnings(next), ...routeWarnings(snap, actor, next)];
      return { ok: true, ...(warnings.length ? { warnings } : {}) };
    },
    "config.adapters": ({ actor }) => adaptersDraft(ctx, actor),
    "config.drafts.create": async ({ actor, body }) => {
      const base = str(body["base_rev"]);
      return createDraft(ctx, actor, sentChanges(body["files"]), str(body["title"]) ?? "", (body["expect"] ?? {}) as Expect, base ? { base: await draftBase(ctx, base), unchanged: [] } : undefined);
    },
    "config.drafts.list": async ({ actor }) => {
      const snap = await active(ctx);
      const rows = await ctx.sql<{ id: string; base_rev: string; version: string; title: string; created_by: string; created_at: Date; status: string; files: Changes }[]>`
        select id, base_rev, version, title, created_by, created_at, status, files from config_drafts where status = 'open' order by created_at desc limit 50`;
      const shown = [];
      for (const d of rows) if (draftReadable(d, actor, await draftPathReadable(ctx, snap, actor, { ...d, version: Number(d.version), applied_rev: null }))) shown.push(d);
      return shown.map(({ files: _f, ...d }) => d);
    },
    "config.drafts.get": async ({ actor, p }) => {
      const d = await getDraft(ctx, p["id"]!);
      const current = await active(ctx);
      const readable = await draftPathReadable(ctx, current, actor, d);
      if (!draftReadable(d, actor, readable)) throw notFound("draft");
      // `edit`: config.drafts.update's own rule (updateDraft): the author, not an untrusted claim, while the draft is open.
      const can = { edit: !actor.untrusted && d.created_by === actor.memberId && d.status === "open" };
      const base = await snapshotFor(ctx, d.base_rev);
      // The base text is the old revision's: it is shown when the path is readable in every tree it belongs to (draftPathReadable).
      return { ...d, can, expect: shownExpect(current, actor, d.expect), diff: draftPreview(base, d, readable) };
    },
    "config.drafts.update": async ({ actor, p, body }) => {
      const d = await updateDraft(ctx, actor, p["id"]!, Number(body["version"]), sentChanges(body["files"]));
      return { ...d, expect: shownExpect(await active(ctx), actor, d.expect) };
    },
    "config.drafts.merge": ({ actor, p, body }) => mergeDraft(ctx, actor, p["id"]!, Number(body["expected_version"]), need(body, "diff_hash")),
    "config.drafts.propose": ({ actor, p }) => proposeDraft(ctx, configActor(actor), p["id"]!),
    "config.drafts.close": ({ actor, p }) => closeDraft(ctx, actor, p["id"]!),
    "channels.move": async ({ actor, p, body }) => {
      const snap = await active(ctx);
      const find = (ref: string) => {
        const r = ref.replace(/^[#/]+/, "");
        const ch = snap.channels.get(r) ?? snap.channels.get(snap.byPath.get(r) ?? "");
        if (!ch || !visible(snap, actor, ch)) throw notFound("channel");
        return ch;
      };
      const ch = find(p["id"]!);
      const parent = str(body["parent"])?.replace(/^[#/]+/, "") ? find(str(body["parent"])!) : null;
      const d = await moveDraft(ctx, configActor(actor), snap, ch, parent, (s, path) => readableConfig(s, actor, path));
      return { ...d, expect: shownExpect(snap, actor, d.expect) };
    },
    "channels.reroute.get": ({ actor, p }) => rerouteOptions(ctx, actor, p["id"]!),
    "channels.reroute": ({ actor, p, body }) => {
      const { reason, until, check, ...fields } = body;
      if (until !== undefined && until !== null && typeof until !== "string") throw invalid("bad_field", "until is a time");
      if (check !== undefined && typeof check !== "boolean") throw invalid("bad_field", "check is true or false: nothing was changed");
      return setReroute(ctx, actor, p["id"]!, { fields, reason: str(reason) ?? "", until: str(until) ?? null, check: check ?? false });
    },
    "channels.reroute.lift": ({ actor, p, body }) => {
      if (Object.keys(body).length) throw invalid("bad_field", `a lift takes no ${Object.keys(body)[0]}: nothing was lifted`);
      return liftReroute(ctx, actor, p["id"]!);
    },
    "channels.hide": async ({ actor, p, body }) => {
      const snap = await active(ctx);
      const ch = snap.channels.get(p["id"]!) ?? snap.channels.get(snap.byPath.get(p["id"]!) ?? "");
      if (!ch || !visible(snap, actor, ch)) throw notFound("channel");
      const me = snap.members.get(actor.memberId);
      if (!me) throw forbidden("members only");
      const path = `people/attention/${me.handle}.yaml`;
      const cur = new Set(snap.hidden.get(actor.memberId) ?? []);
      if (body["show"] === true) cur.delete(ch.id); else cur.add(ch.id);
      const prev = snap.files[path] ? (parseYaml(snap.files[path]!) as Record<string, unknown>) ?? {} : {};
      const text = toYaml({ ...prev, hidden_channels: [...cur] });
      const d = await createDraft(ctx, actor, { [path]: text }, `${body["show"] === true ? "Show" : "Hide"} ${ch.path}`);
      return mergeDraft(ctx, actor, d.id, Number(d.version), d.diff_hash);
    },
    "docs.list": ({ actor, q }) => content.listDocs(ctx, actor, { ...(q["tag"] ? { tag: q["tag"] } : {}), ...(q["prefix"] ? { prefix: q["prefix"] } : {}), ...(q["kind"] ? { kind: q["kind"] } : {}), ...(q["q"] ? { q: q["q"] } : {}) }),
    "access.path": async ({ actor, q }) => {
      const snap = await active(ctx);
      // Normalized as a write normalizes it, so the answer is the write's for the same input; a folder keeps its "/".
      const raw = q["path"] ?? "";
      const path = raw.endsWith("/") ? `${safePath(raw.slice(0, -1))}/` : safePath(raw);
      if (!canReadPath(snap, actor, "workspace", path)) throw notFound("path");
      // A session confined in a sensitive tree (`sensitiveClaim`) is refused the write (mayWrite), so it is told so here.
      const you = { read: true, edit: canWriteDoc(snap, actor, path) && !(await content.sensitiveClaim(ctx, snap, actor)) };
      if (!adminActor(snap, actor)) return { path, you };
      const all = [...snap.members.values()].map((m) => ({ handle: m.handle, a: { memberId: m.id, sessionKind: "cli" as const } }));
      return {
        path, you,
        read: all.filter((m) => canReadPath(snap, m.a, "workspace", path)).map((m) => m.handle),
        edit: all.filter((m) => canEditPath(snap, m.a, "workspace", path)).map((m) => m.handle),
        rules: snap.pathRules.filter((r) => (r.path.endsWith("/") ? path.startsWith(r.path) : r.path === path)),
      };
    },
    "repo.tree": ({ actor, q }) => content.tree(ctx, actor, q["prefix"] ?? ""),
    "docs.library": ({ actor, q }) => content.library(ctx, actor, { ...(q["q"] ? { q: q["q"] } : {}) }),
    "docs.document": ({ actor, q }) => (q["id"] ? docVerbs.readDocumentById(ctx, actor, q["id"], q["path"] ?? null, q["rev"] ?? null) : content.readDocument(ctx, actor, q["path"] ?? "", q["rev"] ?? null)),
    "docs.create": ({ actor, body }) => docVerbs.createDocument(ctx, actor, { create_key: need(body, "create_key"), ...(str(body["title"]) !== undefined ? { title: str(body["title"])! } : {}), body: str(body["body"]) ?? "", ...(Array.isArray(body["tags"]) ? { tags: (body["tags"] as unknown[]).map(String) } : {}), remove_tags: strings(body["remove_tags"]) ?? [] }),
    "docs.meta": ({ actor, body }) => docVerbs.setMeta(ctx, actor, {
      ...docTarget(body), ...(str(body["title"]) !== undefined ? { title: str(body["title"])! } : {}), ...(str(body["front"]) !== undefined ? { front: str(body["front"])! } : {}),
      add_tags: strings(body["add_tags"]), remove_tags: strings(body["remove_tags"]), ...writeId(body),
    }),
    "docs.pages": ({ actor, body }) => docVerbs.changePages(ctx, actor, { ...docTarget(body), change: pageOp(body["op"]), ...bases(body), ...writeId(body) }),
    "docs.receipt": ({ actor, q }) => content.workspace(ctx).then((repo) => repo.exclusive(() => readReceipt(ctx, actor, q["write_id"] ?? ""))),
    "docs.read": ({ actor, q }) => content.readDoc(ctx, actor, q["path"] ?? "", q["rev"] ?? null),
    "docs.write": ({ actor, body }) => content.writeDoc(ctx, actor, {
      path: need(body, "path"), text: str(body["text"]) ?? "", base_rev: str(body["base_rev"]) ?? null, ...(str(body["message"]) ? { message: str(body["message"])! } : {}),
      ...(str(body["title"]) ? { title: str(body["title"])! } : {}), ...(Array.isArray(body["tags"]) ? { tags: (body["tags"] as unknown[]).map(String) } : {}),
      // The web binds its saves to the document and file they were made for (I6), and names each write (I3).
      ...(str(body["doc_id"]) ? { bind: { doc_id: str(body["doc_id"])!, file: str(body["file"]) ?? need(body, "path").split("/").pop()! } } : {}),
      ...writeId(body),
    }),
    "docs.append": ({ actor, body }) => content.appendDoc(ctx, actor, { path: need(body, "path"), text: need(body, "text") }),
    "docs.patch": ({ actor, body }) => content.patchDoc(ctx, actor, { path: need(body, "path"), find: need(body, "find"), replace: str(body["replace"]) ?? "" }),
    "docs.delete": ({ actor, q, body }) => (q["id"] ?? str(body["id"])
      ? docVerbs.deleteDocument(ctx, actor, { id: (q["id"] ?? str(body["id"]))!, ...bases(body) })
      : content.deleteDoc(ctx, actor, q["path"] ?? str(body["path"]) ?? "", q["base_rev"] ?? str(body["base_rev"]) ?? null)),
    "docs.batch": ({ actor, body }) => content.writeBatch(ctx, actor, { files: (body["files"] ?? {}) as Record<string, { text: string | null; base: string | null }>, ...(str(body["message"]) ? { message: str(body["message"])! } : {}) }),
    "docs.log": async ({ actor, q }) => {
      if (q["document"] && q["path"]) return content.documentLog(ctx, actor, q["path"], Math.min(Number(q["limit"] ?? 30), 100));
      await content.mayReadHistory(ctx, actor, q["path"] || null);
      return (await content.workspace(ctx)).log(q["path"] || null, Math.min(Number(q["limit"] ?? 30), 100));
    },
    "docs.diff": async ({ actor, q }) => {
      await content.mayReadHistory(ctx, actor, q["path"] ?? "");
      return { diff: await (await content.workspace(ctx)).diff(q["path"] ?? "", q["from"] ?? "r1", q["to"] ?? null) };
    },
    // By ID, or by path with the bases it read (the web's, for a file with no ID): the verb; by path alone: the CLI's restore.
    "docs.restore": ({ actor, body }) => (str(body["id"]) || body["bases"]
      ? docVerbs.restoreFile(ctx, actor, { ...docTarget(body), ...(str(body["file"]) ? { file: str(body["file"])! } : {}), rev: need(body, "rev"), ...bases(body) })
      : content.restoreDoc(ctx, actor, { path: need(body, "path"), rev: need(body, "rev") })),
    learn: ({ actor, body }) => content.addLearning(ctx, actor, { title: need(body, "title"), body: need(body, "body"), tags: Array.isArray(body["tags"]) ? (body["tags"] as unknown[]).map(String) : [], thread_id: str(body["thread_id"]) ?? null }),
    "projects.list": ({ actor }) => content.listProjects(ctx, actor),
    "projects.get": ({ actor, p }) => content.getProject(ctx, actor, p["slug"]!),
    "projects.start": ({ actor, p }) => content.startProject(ctx, actor, p["slug"]!),
    "projects.create": ({ actor, body }) => content.createProject(ctx, actor, {
      slug: str(body["slug"]) ?? null, title: str(body["title"]) ?? null, goal: need(body, "goal"), lead: str(body["lead"]) ?? null,
      template: str(body["template"]) ?? null, owner: str(body["owner"]) ?? null, parent: content.parentInput(body["parent"]),
      lead_channel: optText(body, "lead_channel"), kind: optText(body, "kind"),
    }),
    "projects.conclude": ({ actor, p, body }) => content.concludeProject(ctx, actor, p["slug"]!, { summary: str(body["summary"]) ?? null }),
    "projects.reopen": ({ actor, p }) => content.reopenProject(ctx, actor, p["slug"]!),
    "projects.transfer": ({ actor, p, body }) => content.transferProject(ctx, actor, p["slug"]!, { to: need(body, "to") }),
    "projects.lead": ({ actor, p, body }) => {
      const ids = files.fileIds(body["files"]);
      return content.leadMessage(ctx, actor, p["slug"]!, ids.length ? str(body["body"]) ?? "" : need(body, "body"), ids);
    },
    "projects.wake": ({ actor, p, body }) => content.setLeadWake(ctx, actor, p["slug"]!, {
      in: str(body["in"]) ?? null, at: str(body["at"]) ?? null, note: str(body["note"]) ?? null, cancel: body["cancel"] === true,
    }),
    "projects.kind_apply": ({ actor, p, body }) => {
      // An instance or a plan that got lost on the way would read as "every live instance" or "a preview": refused.
      const odd = Object.keys(body).find((k) => !["fields", "instance", "plan"].includes(k));
      if (odd !== undefined) throw invalid("bad_field", `kind-apply takes fields, instance and plan, not ${odd}`, { invalid: [{ path: odd, message: "unknown" }] });
      return content.kindApply(ctx, actor, p["slug"]!, { fields: body["fields"], instance: body["instance"], plan: body["plan"] });
    },
    "projects.follows": ({ actor, p }) => content.projectFollows(ctx, actor, p["slug"]!),
    "projects.follow": ({ actor, p }) => content.followDepartment(ctx, actor, p["slug"]!, p["department"]!, true),
    "projects.unfollow": ({ actor, p }) => content.followDepartment(ctx, actor, p["slug"]!, p["department"]!, false),
    "leads.templates": ({ actor }) => content.leadTemplates(ctx, actor),
    "leads.template_create": ({ actor, body }) => leadsAdmin.createLeadTemplate(ctx, actor, need(body, "name"), {
      title: field(body, "title") ?? "", description: field(body, "description") ?? "", prompt: field(body, "prompt") ?? "", model: field(body, "model", true), effort: field(body, "effort", true), ...runField(body),
    }),
    "leads.template_edit": ({ actor, p, body }) => {
      const [title, description, prompt] = [field(body, "title"), field(body, "description"), field(body, "prompt")];
      return leadsAdmin.editLeadTemplate(ctx, actor, p["name"]!, {
        ...(title !== undefined ? { title } : {}), ...(description !== undefined ? { description } : {}), ...(prompt !== undefined ? { prompt } : {}),
        model: field(body, "model", true), effort: field(body, "effort", true), ...runField(body),
      });
    },
    "leads.template_remove": ({ actor, p, body }) => leadsAdmin.removeLeadTemplate(ctx, actor, p["name"]!, body["force"] === true),
    // `channel` is required: null or blank clears, other text sets. A missing key (an empty, misspelt or malformed body) never clears.
    "leads.channel": ({ actor, body }) => {
      const x = body["channel"];
      if (x !== null && typeof x !== "string") throw invalid("bad_field", "channel is required: a channel, or null to clear", { invalid: [{ path: "channel", message: `got ${JSON.stringify(x) ?? "nothing"}` }] });
      return leadsAdmin.setLeadsChannel(ctx, actor, x);
    },
    "projects.edit": ({ actor, p, body }) => {
      const set: content.ProjectEdit = {};
      // `parent` is one slug or a list (ADR 0025); editProject checks it.
      for (const k of content.EDIT_KEYS) if (k in body) (set as Record<string, unknown>)[k] = body[k];
      // The owner is not a field (ADR 0009, I-1): refused, pointing at transfer.
      if ("owner" in body) (set as Record<string, unknown>)["owner"] = body["owner"];
      if ("kind" in body && typeof body["kind"] !== "boolean") throw invalid("bad_field", "kind is true or false", { invalid: [{ path: "kind", message: `got ${JSON.stringify(body["kind"])}` }] });
      return content.editProject(ctx, actor, p["slug"]!, { set, base_rev: str(body["base_rev"]) ?? null, ...(typeof body["kind"] === "boolean" ? { kind: body["kind"] } : {}) });
    },
    "leads.options": ({ actor, q }) => content.leadOptions(ctx, actor, { lead_channel: q["lead_channel"] ?? null, project: q["project"] ?? null, owner: q["owner"] ?? null }),
    "auth.tickets": async ({ c, actor, body }) => {
      const purpose = need(body, "purpose");
      if (!["login", "cli-login", "host"].includes(purpose)) throw invalid("bad_purpose", "purpose is login, cli-login or host");
      const t = await issueTicketAs(ctx, actor, purpose as "login", need(body, "handle"));
      c.header("cache-control", "no-store");
      return { ...t, url: purpose === "login" ? `${ctx.publicUrl}/login?t=${t.ticket}` : undefined, ...(purpose === "login" && (await active(ctx)).members.get(t.member_id)?.kind === "human" ? { sign_in: await sso.linkForms(ctx, t.ticket) } : {}), ...(purpose === "cli-login" ? cliOnboarding(ctx.publicUrl, t.ticket) : {}), ...(purpose === "host" ? hostOnboarding(ctx.publicUrl, need(body, "handle"), t.ticket) : {}) };
    },
    "auth.exchange": async ({ c, body }) => (body["code"] !== undefined
      ? redeemCode(ctx, need(body, "code"), need(body, "verifier"), str(body["device"]) ?? null, clientOf(c))
      : redeem(ctx, need(body, "ticket"), ["cli-login", "login"], "cli", str(body["device"]) ?? null)),
    "auth.code": ({ c, actor, body }) => {
      c.header("cache-control", "no-store");
      return issueLoginCode(ctx, actor, need(body, "challenge"));
    },
    "auth.providers": () => sso.listProviders(ctx),
    "identities.list": ({ actor, q }) => sso.listIdentities(ctx, actor, q["member"] || undefined),
    "identities.unlink": ({ actor, p }) => sso.unlinkIdentity(ctx, actor, p["id"]!),
    "signups.list": ({ actor }) => signups.listSignups(ctx, actor),
    "signups.approve": ({ actor, p, body }) => {
      const teams = body["teams"];
      if (teams !== undefined && !(Array.isArray(teams) && teams.every((x) => typeof x === "string"))) throw invalid("bad_field", "teams is a list of team names");
      return signups.approveSignup(ctx, actor, p["id"]!, teams ? { teams } : {});
    },
    "signups.deny": ({ actor, p }) => signups.denySignup(ctx, actor, p["id"]!),
    "signups.reopen": ({ actor, p }) => signups.reopenSignup(ctx, actor, p["id"]!),
    "auth.logout": async ({ session }) => {
      if (session) await revokeSession(ctx, session.sessionId);
      return {};
    },
    "ops.kill": ({ actor, body }) => kill(ctx, actor, { scope: (str(body["scope"]) ?? "installation") as "installation", ...(str(body["target"]) ? { target: str(body["target"])! } : {}), mode: (str(body["mode"]) ?? "stop") as "stop", reason: need(body, "reason") }),
    "ops.lift": async ({ actor, p }) => {
      await lift(ctx, actor, p["id"]!);
      return {};
    },
    "ops.kills": () => kills(ctx),
    "ops.reroutes": ({ actor }) => listReroutes(ctx, actor),
    "ops.remotes": async ({ actor }) => {
      const snap = await active(ctx);
      if (!adminActor(snap, actor)) throw refuse(snap, actor, "admins only");
      const st = await ctx.sql<{ repo: string; remote: string; last_pushed_sha: string | null; status: string; last_error: string | null; updated_at: Date }[]>`select * from remote_state`;
      return snap.remotes.map((r) => ({ ...r, ...(st.find((s) => s.repo === r.repo && s.remote === r.name) ?? { status: "pending" }) }));
    },
    "ops.claims": ({ actor, q }) => v.opsClaims(ctx, actor, q["stale"] === "true"),
    "ops.doctor": ({ actor }) => doctor(ctx, actor),
    "host.enrol": async ({ c, body }) => {
      // A worker class's reusable token enrols a fresh ephemeral wrapper (ADR 0014); a host ticket, the agent's permanent one.
      if (body["class_token"] !== undefined) {
        return fleet.enrolWrapper(ctx, { token: need(body, "class_token"), name: optText(body, "name"), instance_id: str(body["instance_id"]) ?? null, client: clientOf(c) });
      }
      // A machine whose request its person approved (`host.connect`); until they do, it is told to wait.
      if (body["connect"] !== undefined) return connect.collectConnect(ctx, need(body, "connect"), str(body["instance_id"])?.slice(0, 200).toWellFormed() ?? null);
      const r = await redeem(ctx, need(body, "ticket"), ["host"], "host", str(body["instance_id"]) ?? null);
      const snap = await active(ctx);
      return { token: r.token, member_id: r.member_id, handle: snap.members.get(r.member_id)?.handle ?? null };
    },
    "host.connect": ({ c, body }) => connect.askToConnect(ctx, body, clientOf(c)),
    "host.hello": async ({ session, body }) => {
      const host = hostRef(session);
      const agentId = host.memberId;
      const snap = await active(ctx);
      const agent = snap.members.get(agentId);
      if (agent?.kind !== "agent") throw forbidden("this wrapper's member is not an agent in the configuration");
      const disk = diskOf(body);
      const environments = advertisedEnvironments(body["environments"]);
      const advert: w.Advert = {
        // Read once, here: other agents' offers and pages read it too, so what is no run or no option is left out.
        runs: advertRuns(body["runs"]),
        workspaces: Array.isArray(body["workspaces"]) ? (body["workspaces"] as unknown[]).map(String) : [],
        capacity: capacityOf(body),
        scripts: body["scripts"] === true,
        ...(str(body["runtime_mode"]) ? { runtime_mode: str(body["runtime_mode"])! } : {}),
        ...(Number.isInteger(body["previews"]) ? { previews: body["previews"] as number } : {}),
        ...(environments.length ? { environments } : {}),
        ...(body["prepares"] === true ? { prepares: true } : {}),
      };
      // A hello without `disk` (an older wrapper, or one whose filesystem cannot say) clears what an earlier one reported.
      // This wrapper's own row: a second wrapper of the agent never overwrites it (ADR 0014).
      const [h] = await ctx.sql<{ ephemeral: boolean; leads: boolean; name: string | null }[]>`
        insert into hosts (id, member_id, adverts, version, last_seen_at, disk_free_bytes, disk_total_bytes)
        values (${host.hostId}, ${agentId}, ${ctx.sql.json(advert as never)}, ${str(body["version"]) ?? null}, now(), ${disk?.free_bytes ?? null}, ${disk?.total_bytes ?? null})
        on conflict (id) do update set adverts = excluded.adverts, version = excluded.version, last_seen_at = now(), draining_at = null,
          disk_free_bytes = excluded.disk_free_bytes, disk_total_bytes = excluded.disk_total_bytes
        where hosts.pruned_at is null
        returning ephemeral, leads, name`;
      if (!h) throw new Problem(401, "unauthenticated", "This wrapper was pruned; enrol a new one");
      ctx.wake("hello");
      const recommended = await release();
      // `lead_lane`: this server offers leads' wakes on `host.offer` with `lane: "lead"` (ADR 0009), to a wrapper that takes
      // them; `adapters`: whose runs it may advertise (ADR 0023), T3 Code's alone when a server says nothing; `ephemeral`: a worker class's wrapper (ADR 0014), which is pruned when it stops. `session_expires_in_s`: what is
      // left of an ephemeral wrapper's bounded session, by the server's clock, so it can step aside before the session ends.
      // `previews`: whether live previews are on here (ADR 0022).
      const [s] = h.ephemeral ? await ctx.sql<{ s: number }[]>`select greatest(0, extract(epoch from expires_at - now()))::int s from sessions where id = ${session!.sessionId}` : [];
      return { member: agent.handle, skill: snap.skill, recommended_version: recommended.version, recommended_build_time: recommended.buildTime, adapters: WRAPPER_ADAPTERS, lead_lane: h.leads, ephemeral: h.ephemeral, wrapper: { id: host.hostId, name: h.name }, previews: !!ctx.previewDomain, ...(s ? { session_expires_in_s: s.s } : {}) };
    },
    "host.offer": async ({ c, session, body }) => {
      const host = hostRef(session);
      const only = str(body["thread"]) ?? null;
      const lane = body["lane"] === "lead" ? "lead" : "work";
      const tracked = trackedOf(body);
      if (lane === "lead") await takesLeads(host);
      const deadline = Date.now() + waitOf(body);
      for (;;) {
        const seen = wakes;
        // `lane: "lead"`: a lead's next wake (ADR 0009), polled apart from work so it never waits on capacity.
        const o = await w.offer(ctx, host, only, body["now_only"] === true, lane, tracked);
        if (o || Date.now() >= deadline) return o ?? { offer: null };
        // A wake while the offer was being looked for may be news it did not read: look again rather than wait past it.
        if (wakes === seen) await waitWake(deadline - Date.now());
        // A wrapper gone (its connection closed) or draining takes nothing from this poll: once a restarted wrapper's
        // hello clears the drain, an offer made here would go to a process that no longer reads it.
        if (c.req.raw.signal.aborted) return { offer: null };
        const [h] = await ctx.sql<{ draining_at: Date | null }[]>`select draining_at from hosts where id = ${host.hostId}`;
        if (h?.draining_at) return { offer: null };
      }
    },
    // Swarms (ADR 0017): `:id` is the huddle, or one of its seat threads (a seat's run names its own).
    "swarm.show": ({ actor, p, q }) => swarm.show(ctx, actor, p["id"]!, { digests: q["digests"] === "1" || q["digests"] === "true" }),
    "swarm.start": ({ actor, p, body }) => swarm.start(ctx, actor, p["id"]!, body),
    "swarm.set": ({ actor, p, body }) => swarm.set(ctx, actor, p["id"]!, body),
    "swarm.invite": ({ actor, p, body }) => swarm.invite(ctx, actor, p["id"]!, body),
    "swarm.brief": ({ actor, p, body }) => swarm.brief(ctx, actor, p["seat"]!, body),
    "swarm.pause": ({ actor, p, body }) => swarm.pause(ctx, actor, p["id"]!, body),
    "swarm.resume": ({ actor, p, body }) => swarm.resume(ctx, actor, p["id"]!, body),
    "swarm.stop": ({ actor, p }) => swarm.stop(ctx, actor, p["id"]!),
    "swarm.post": ({ actor, p, body }) => swarm.post(ctx, actor, p["id"]!, body),
    "swarm.wait": ({ actor, p, body }) => swarm.wait(ctx, actor, p["id"]!, body),
    "swarm.budget": ({ actor, p, body }) => spend.adjust(ctx, actor, p["id"]!, body),
    "board.show": ({ actor, p }) => board.board(ctx, actor, p["id"]!),
    "board.add": ({ actor, p, body }) => board.addItem(ctx, actor, p["id"]!, body),
    "board.item": ({ actor, p }) => board.item(ctx, actor, p["item"]!),
    "board.edit": ({ actor, p, body }) => board.editItem(ctx, actor, p["item"]!, body),
    "board.move": ({ actor, p, body }) => board.moveItem(ctx, actor, p["item"]!, body),
    "board.link": ({ actor, p, body }) => board.linkItem(ctx, actor, p["item"]!, body),
    "board.ask_verify": ({ actor, p }) => board.askVerify(ctx, actor, p["item"]!),
    "board.dispute": ({ actor, p, body }) => board.dispute(ctx, actor, p["item"]!, body),
    "board.fork": ({ actor, p, body }) => board.fork(ctx, actor, p["item"]!, body),
    "host.heartbeat": async ({ session, body }) => {
      const disk = diskOf(body);
      const beat = await w.heartbeat(ctx, hostOf(session), beatClaimsOf(body), idsOf(body, "parked"), disk);
      // Only a regular beat names the wrapper's previews (ADR 0022): a probe or an ack says nothing about them.
      return Array.isArray(body["previews"]) ? { ...beat, previews: await previews.beatPreviews(ctx, hostOf(session), idsOf(body, "previews")) } : beat;
    },
    "host.preview.start": ({ session, body }) => previews.startPreview(ctx, hostOf(session), body),
    "host.preview.report": ({ session, p, body }) => previews.reportPreview(ctx, hostOf(session), p["id"]!, body),
    "previews.list": ({ actor }) => previews.listPreviews(ctx, actor),
    "previews.open": async () => {
      throw notFound("route"); // mounted below: it answers a browser
    },
    "previews.stop": ({ actor, p }) => previews.stopPreview(ctx, actor, p["id"]!),
    "previews.share": ({ actor, p, body }) => previews.sharePreview(ctx, actor, p["id"]!, body["undo"] === true),
    "previews.revoke": ({ actor, p }) => previews.revokePreview(ctx, actor, p["id"]!),
    // A lead acts with its agent's own session, not a claim token: one per wrapper, replaced on request.
    // Refused to an ephemeral wrapper first: issuing one would revoke the permanent wrapper's (ADR 0014).
    "host.agent_session": async ({ session, body }) => {
      const host = hostRef(session);
      await takesLeads(host);
      return { token: await agentSession(ctx, host.memberId, str(body["keep"]) ?? null) };
    },
    // Drains this wrapper only. An ephemeral wrapper that is shutting down (`terminate`, as on ECS scale-in) is pruned at
    // once: it never comes back, so its claims follow the channel's on_lost now (held by default) rather than after they are lost.
    "host.bye": async ({ session, body }) => {
      const host = hostRef(session);
      const [h] = await ctx.sql<{ ephemeral: boolean }[]>`select ephemeral from hosts where id = ${host.hostId}`;
      if (h?.ephemeral && body["reason"] === "terminate") {
        await tx(ctx.sql, async (t) => w.pruneWrapper(ctx, t, await active(ctx, t), host.hostId, "host_terminating", host.memberId));
        ctx.wake("ready");
        return { pruned: true };
      }
      // A pruned wrapper's row (ADR 0014) stays as its prune left it, even for a bye that authenticated before that committed.
      await tx(ctx.sql, async (t) => {
        const r = await t`update hosts set draining_at = now() where id = ${host.hostId} and pruned_at is null returning 1`;
        if (r.length) await previews.endPreviews(t, t`p.host_id = ${host.hostId}`, "ended", "wrapper_stopped");
      });
      return {};
    },
    "claims.redeem": ({ p, body }) => runners.redeemWake(ctx, p["id"]!, need(body, "key"), str(body["code"]) ?? null),
    "runners.list": ({ actor }) => runners.listRunners(ctx, actor),
    "runners.stop": ({ actor, p }) => runners.switchRunner(ctx, actor, p["name"]!, true),
    "runners.start": ({ actor, p }) => runners.switchRunner(ctx, actor, p["name"]!, false),
    "runners.key": ({ actor, p }) => runners.newRunnerKey(ctx, actor, p["name"]!),
    "runners.key.revoke": ({ actor, p }) => runners.revokeRunnerKey(ctx, actor, p["name"]!),
    "claims.activate": ({ session, p }) => w.hostClaimActivate(ctx, hostOf(session), p["id"]!),
    "claims.started": async ({ session, p, body }) => {
      await w.claimStarted(ctx, hostOf(session), p["id"]!, need(body, "t3_thread_id"));
      return {};
    },
    "claims.report": async ({ session, p, body }) => {
      await w.report(ctx, hostOf(session), p["id"]!, body as { outcome: string });
      return {};
    },
    "hooks.inbound.open": async () => {
      throw new Problem(404, "not_found", "no such hook"); // mounted below with the raw body
    },
    "email.ses": async () => {
      throw notFound("route"); // mounted below with the raw body (SNS signs it)
    },
    "email.status": ({ actor }) => email.emailStatus(ctx, actor),
    "email.route": ({ actor, q }) => email.explainRoute(ctx, actor, q["address"] ?? ""),
    "email.routes.move": ({ actor }) => email.moveRoutes(ctx, actor),
    "email.drafts.create": ({ actor, p, body }) => email.createDraft(ctx, actor, p["id"]!, body),
    "email.drafts.list": ({ actor, q }) => email.listDrafts(ctx, actor, { ...(q["thread"] ? { thread: q["thread"] } : {}), ...(q["state"] ? { state: q["state"] } : {}) }),
    "email.drafts.get": ({ actor, p }) => email.getDraft(ctx, actor, p["id"]!),
    "email.drafts.edit": ({ actor, p, body }) => email.editDraft(ctx, actor, p["id"]!, body),
    "email.drafts.request": ({ actor, p, body }) => email.requestSend(ctx, actor, p["id"]!, str(body["of"]) ?? null),
    "email.drafts.send": ({ actor, p, body }) => email.sendDraft(ctx, actor, p["id"]!, body),
    "email.drafts.discard": ({ actor, p }) => email.discardDraft(ctx, actor, p["id"]!),
    "email.suppressions": ({ actor }) => email.listSuppressions(ctx, actor),
    "email.unsuppress": ({ actor, body }) => email.removeSuppression(ctx, actor, str(body["address"]) ?? ""),
    "email.drafts.reject": ({ actor, p, body }) => email.rejectDraft(ctx, actor, p["id"]!, body),
    "email.followup.chase": ({ actor, p, body }) => email.chaseFollowUp(ctx, actor, p["id"]!, body),
    "email.followup.wait": ({ actor, p, body }) => email.waitFollowUp(ctx, actor, p["id"]!, body),
    "email.followup.clear": ({ actor, p }) => email.clearFollowUp(ctx, actor, p["id"]!),
    "email.notices.dismiss": ({ actor, p }) => email.dismissNotice(ctx, actor, p["id"]!),
    // `tag` repeats, or holds several, one a line (as docs.list's).
    "email.contacts.list": ({ c, actor, q }) => contacts.listContacts(ctx, actor, { ...(q["view"] ? { view: q["view"] } : {}), tags: (c.req.queries("tag") ?? []).flatMap((t) => t.split("\n")).filter(Boolean), ...(q["q"] ? { q: q["q"] } : {}), ...(q["filter"] ? { filter: q["filter"] } : {}) }),
    "email.contacts.get": ({ actor, p }) => contacts.getContact(ctx, actor, p["id"]!),
    "email.contacts.add": ({ actor, body }) => contacts.addContactByHand(ctx, actor, body),
    "email.contacts.edit": ({ actor, p, body }) => contacts.editContact(ctx, actor, p["id"]!, body),
    "email.contacts.tag": ({ actor, p, body }) => contactChanges.tag(ctx, actor, p["id"]!, body),
    "email.contacts.untag": ({ actor, p }) => contacts.untagContact(ctx, actor, p["id"]!, p["tag"]!),
    "email.contacts.tags": ({ actor, q }) => contacts.suggestTags(ctx, actor, q["q"]),
    "email.contacts.why": ({ actor, p }) => contacts.tagHistory(ctx, actor, p["id"]!, p["tag"]!),
    "email.contacts.timeline": ({ actor, p, q }) => contacts.contactTimeline(ctx, actor, p["id"]!, q["kind"] || undefined),
    "email.contacts.notes.add": ({ actor, p, body }) => contactChanges.note(ctx, actor, p["id"]!, body),
    "email.contacts.notes.edit": ({ actor, p, body }) => contacts.editNote(ctx, actor, p["id"]!, body),
    "email.contacts.notes.remove": ({ actor, p }) => contacts.removeNote(ctx, actor, p["id"]!),
    "email.contacts.notes.restore": ({ actor, p }) => contacts.restoreNote(ctx, actor, p["id"]!),
    "email.contacts.notes.why": ({ actor, p }) => contacts.noteSource(ctx, actor, p["id"]!),
    "email.contacts.ignore": ({ actor, p }) => contacts.ignoreContact(ctx, actor, p["id"]!, true),
    "email.contacts.unignore": ({ actor, p }) => contacts.ignoreContact(ctx, actor, p["id"]!, false),
    "email.contacts.propose": ({ actor, p, body }) => proposals.propose(ctx, actor, p["id"]!, body),
    "email.contacts.accept": ({ actor, p, body }) => proposals.accept(ctx, actor, p["id"]!, body),
    "email.contacts.dismiss": ({ actor, p, body }) => proposals.dismiss(ctx, actor, p["id"]!, body),
    "email.contacts.undo": ({ actor, p }) => contactChanges.undo(ctx, actor, p["id"]!),
    "email.contacts.redo": ({ actor, p }) => contactChanges.redo(ctx, actor, p["id"]!),
    "email.contacts.changes": ({ actor, q }) => contactChanges.whatsNew(ctx, actor, { ...(q["by"] ? { by: q["by"] } : {}), ...(q["since"] ? { since: q["since"] } : {}), ...(q["source"] ? { source: q["source"] } : {}) }),
    "email.contacts.remove": ({ actor, p }) => contacts.removeContact(ctx, actor, p["id"]!),
    "hooks.inbound": async () => {
      throw new Problem(404, "not_found", "no such hook"); // mounted below with the raw body
    },
    // Mounted below with raw bytes (ADR 0011).
    "files.upload": async () => {
      throw notFound("route");
    },
    "files.get": async () => {
      throw notFound("route");
    },
    "claims.files.get": async () => {
      throw notFound("route");
    },
    "passkeys.register.options": ({ c, actor }) => passkeys.registerOptions(ctx, actor, rpOf(c)),
    "passkeys.register.verify": ({ c, actor, body }) => passkeys.registerVerify(ctx, actor, rpOf(c), body as never),
    // Sign-in needs no session: each client is rate limited, and pending flows are capped (passkeys.ts).
    "passkeys.login.options": ({ c }) => passkeys.loginOptions(rpOf(c), clientOf(c)),
    "passkeys.login.verify": async ({ c, body }) => {
      const r = await passkeys.loginVerify(ctx, rpOf(c), body as never, c.req.header("user-agent") ?? null, clientOf(c));
      setCookie(c, "mue_session", r.token, cookieOpts(c));
      return { member_id: r.member_id };
    },
    "passkeys.list": ({ actor, q }) => passkeys.listPasskeys(ctx, actor, q["member"] || undefined),
    "passkeys.revoke": async ({ actor, p }) => {
      await passkeys.revokePasskey(ctx, actor, p["id"]!);
      return {};
    },
    "people.invite": ({ c, actor, body }) => {
      c.header("cache-control", "no-store");
      const kind = body["kind"] ?? "human";
      if (kind !== "human" && kind !== "agent") throw invalid("bad_kind", "kind is human or agent");
      return people.invite(ctx, actor, { handle: need(body, "handle"), name: str(body["name"]) ?? "", kind, ...(str(body["role"]) ? { role: str(body["role"]) as "member" } : {}) });
    },
    "people.suspend": ({ actor, p, body }) => people.suspend(ctx, actor, p["handle"]!, body["undo"] !== true),
    "people.remove": ({ actor, p }) => people.remove(ctx, actor, p["handle"]!),
    "people.manager": ({ actor, p, body }) => people.setManager(ctx, actor, p["handle"]!, body["manager"] === null ? null : need(body, "manager")),
    "people.team_manager": ({ actor, p, body }) => people.setTeamManager(ctx, actor, p["team"]!, body["manager"] === null ? null : need(body, "manager")),
    "people.role": ({ actor, p, body }) => people.setRole(ctx, actor, p["handle"]!, need(body, "role") as "member"),
    "people.team_create": ({ actor, body }) => people.createTeam(ctx, actor, need(body, "name"), str(body["title"])),
    "people.team_rename": ({ actor, p, body }) => people.renameTeam(ctx, actor, p["team"]!, need(body, "title")),
    "people.team_delete": ({ actor, p }) => people.deleteTeam(ctx, actor, p["team"]!),
    "people.team_members": ({ actor, p, body }) => people.setTeamMembers(ctx, actor, p["team"]!, { add: Array.isArray(body["add"]) ? (body["add"] as unknown[]).map(String) : [], remove: Array.isArray(body["remove"]) ? (body["remove"] as unknown[]).map(String) : [] }),
    "people.audit": ({ actor, p }) => people.auditMember(ctx, actor, p["handle"]!),
    "fleet.demand": ({ actor }) => fleet.fleetDemand(ctx, actor),
    "fleet.rotate": ({ c, actor, p }) => {
      c.header("cache-control", "no-store");
      return fleet.rotateToken(ctx, actor, p["handle"]!);
    },
    "fleet.revoke": ({ actor, p, body }) => fleet.revokeToken(ctx, actor, p["handle"]!, body["live"] === true),
    "fleet.kick": ({ actor, p }) => fleet.kickWrapper(ctx, actor, p["id"]!),
    "holds.clear": ({ actor, p, body }) => clearHolds(ctx, actor, p["handle"]!, body),
    "sessions.list": async ({ actor, session }) => (await people.sessions(ctx, actor)).map((s) => ({ ...s, current: s["id"] === session?.sessionId })),
    "sessions.revoke": async ({ actor, p }) => {
      await people.revokeSession(ctx, actor, p["id"]!);
      return {};
    },
    "config.export": async ({ actor, q }) => {
      const current = await active(ctx);
      if (actor.untrusted) throw forbidden("an untrusted claim cannot export configuration");
      const snap = q["rev"] ? await snapshotFor(ctx, q["rev"]) : current;
      return { rev: snap.rev, files: Object.fromEntries(Object.entries(snap.files).filter(([path]) => readableConfig(current, actor, path, snap))) };
    },
    "databases.list": ({ actor }) => dbs.list(ctx, actor),
    "databases.schema": ({ actor, p }) => dbs.schema(ctx, actor, p["name"]!),
    "databases.query": ({ c, actor, p, body }) => {
      c.header("cache-control", "no-store");
      return dbs.query(ctx, actor, p["name"]!, need(body, "sql"));
    },
    "databases.rows": ({ c, actor, p, q }) => {
      c.header("cache-control", "no-store");
      return dbs.rows(ctx, actor, p["name"]!, q);
    },
    "databases.edit": ({ actor, p, body }) => dbs.editRow(ctx, actor, p["name"]!, body),
    "databases.sync": ({ actor, p, body }) => dbs.sync(ctx, actor, p["name"]!, body),
    "databases.syncs": ({ actor, p }) => dbs.syncs(ctx, actor, p["name"]!),
    "databases.logs": ({ c, actor, q }) => {
      c.header("cache-control", "no-store");
      return dbs.logs(ctx, actor, q);
    },
    "connectors.list": ({ actor }) => listConnectors(ctx, actor, opts.connectors),
    "links.preview": ({ actor, q }) => links.linkPreview(ctx, actor, q["code"] ?? ""),
    "links.confirm": async ({ c, actor, body }) => {
      const { verify, ...out } = await links.confirmLink(ctx, actor, need(body, "code"));
      // The claim's one-time value, for this browser only: never in a URL or the JSON (ADR 0016).
      setCookie(c, links.LINK_COOKIE, verify, { ...cookieOpts(c), path: `/connectors/${out.connector}/link`, maxAge: 600 });
      return out;
    },
    "me.agent": ({ actor }) => own.myAgent(ctx, actor),
    "me.agent.setup": ({ actor }) => own.setUpMyAgent(ctx, actor),
    "me.agent.connect.get": ({ actor, q }) => connect.viewConnect(ctx, actor, q["code"] ?? ""),
    "me.agent.connect": ({ actor, body }) => connect.answerConnect(ctx, actor, { code: need(body, "code"), approve: body["approve"] === true, run: str(body["run"]), workspace: str(body["workspace"]) }),
    "me.agent.host": async ({ actor }) => {
      await hosting.askForHosting(ctx, actor);
      return own.myAgent(ctx, actor);
    },
    "me.agent.host.cancel": async ({ actor }) => {
      await hosting.dropHostingAsk(ctx, actor);
      return own.myAgent(ctx, actor);
    },
    "members.host.end": ({ actor, p }) => hosting.endHosting(ctx, actor, p["handle"]!),
    "me.agent.run": ({ actor, body }) => own.setMyAgentRun(ctx, actor, { run: need(body, "run"), workspace: need(body, "workspace") }),
    "links.list": ({ actor, q }) => links.listLinks(ctx, actor, q["all"] === "true"),
    "links.remove": ({ actor, body }) => links.unlink(ctx, actor, { connector: need(body, "connector"), workspace: need(body, "workspace"), user: need(body, "user") }),
    "secrets.list": ({ actor }) => listSecrets(ctx, actor),
    "secrets.set": ({ actor, p, body }) => setSecret(ctx, actor, p["name"]!, str(body["value"]) ?? ""),
    "secrets.reveal": ({ actor, p }) => revealSecret(ctx, actor, p["name"]!),
    "secrets.delete": ({ actor, p }) => deleteSecret(ctx, actor, p["name"]!),
    "secrets.events": ({ actor, p, q }) => secretEvents(ctx, actor, p["name"]!, limitOf(q)),
    "claims.secrets": ({ session, p }) => deliverSecrets(ctx, hostOf(session), p["id"]!),
    "claims.transcript.put": ({ session, p, body }) => putTranscript(ctx, hostOf(session), p["id"]!, body),
    "claims.transcript": ({ actor, p }) => getTranscript(ctx, actor, p["id"]!),
    "runs.list": ({ actor, q }) => listRuns(ctx, actor, q),
    "experiments.get": ({ actor, p }) => experimentReport(ctx, actor, p["id"]!),
    "experiments.pin": ({ actor, body }) => pinArm(ctx, actor, { thread: need(body, "thread"), arm: need(body, "arm"), ...(str(body["experiment"]) ? { experiment: str(body["experiment"])! } : {}) }),
    "hooks.create": ({ actor, p }) => createHook(ctx, actor, p["id"]!),
    "hooks.list": ({ actor }) => listHooks(ctx, actor),
    "workflows.run": ({ actor, p }) => runSchedule(ctx, actor, p["id"]!, p["workflow"]!),
    "hooks.revoke": async ({ actor, p }) => {
      await revokeHook(ctx, actor, p["id"]!);
      return {};
    },
    "telemetry.projects": ({ actor, q }) => telAdmin.projects(ctx, actor, q),
    "telemetry.project_new": ({ actor, body }) => telAdmin.projectNew(ctx, actor, body),
    "telemetry.key_new": ({ actor, p, body }) => telAdmin.keyNew(ctx, actor, p["slug"]!, body),
    "telemetry.key_revoke": ({ actor, p }) => telAdmin.keyRevoke(ctx, actor, p["key"]!),
    "telemetry.gates": ({ actor }) => telAdmin.gates(ctx, actor),
    "telemetry.gate_new": ({ actor, body }) => telAdmin.gateNew(ctx, actor, body),
    "telemetry.gate_revoke": ({ actor, p }) => telAdmin.gateRevoke(ctx, actor, p["id"]!),
    "telemetry.releases": ({ actor, p }) => tel.listReleases(ctx, actor, p["slug"]!),
    "telemetry.release": ({ actor, p, body }) => tel.registerRelease(ctx, actor, p["slug"]!, body),
    // Mounted below with its gzip body.
    "telemetry.sourcemaps_upload": async () => {
      throw notFound("route");
    },
    "telemetry.sourcemaps": ({ actor, p, q }) => sourcemaps.listSourcemaps(ctx, actor, p["slug"]!, q["release"]),
    "telemetry.sourcemaps_delete": ({ actor, p, body }) => sourcemaps.deleteSourcemaps(ctx, actor, p["slug"]!, body),
    "telemetry.drops": ({ actor, q }) => telAdmin.drops(ctx, actor, q),
    "errors.list": ({ actor, q }) => tel.listIssues(ctx, actor, { ...q, ...limitOf(q) }),
    "errors.report": ({ actor, p, body }) => tel.reportFinding(ctx, actor, p["slug"]!, body),
    "errors.show": ({ actor, p }) => tel.showIssue(ctx, actor, p["id"]!),
    "errors.events": ({ actor, p, q }) => tel.issueEvents(ctx, actor, p["id"]!, limitOf(q)),
    "errors.trace": ({ actor, p }) => tel.traceEvents(ctx, actor, p["trace"]!),
    "errors.resolve": ({ actor, p, body }) => tel.setIssueStatus(ctx, actor, p["id"]!, "resolve", body),
    "errors.expect": ({ actor, p, body }) => tel.setIssueStatus(ctx, actor, p["id"]!, "expect", body),
    "errors.ignore": ({ actor, p, body }) => tel.setIssueStatus(ctx, actor, p["id"]!, "ignore", body),
    "errors.reopen": ({ actor, p, body }) => tel.setIssueStatus(ctx, actor, p["id"]!, "reopen", body),
    "analytics.events": ({ actor, q }) => telP2.analyticsEvents(ctx, actor, q),
    "analytics.dau": ({ actor, q }) => telP2.analyticsDau(ctx, actor, q),
    "analytics.wau": ({ actor, q }) => telP2.analyticsWau(ctx, actor, q),
    "analytics.adoption": ({ actor, q }) => telP2.analyticsAdoption(ctx, actor, q),
    "analytics.funnel": ({ actor, q }) => telP2.analyticsFunnel(ctx, actor, q),
    "analytics.list": ({ actor, q }) => telP2.analyticsList(ctx, actor, q),
    "analytics.series": ({ actor, q }) => telP2.analyticsSeries(ctx, actor, q),
    "flags.list": ({ actor, q }) => telP2.flagsList(ctx, actor, q),
    "flags.new": ({ actor, p, body }) => telP2.flagsNew(ctx, actor, p["slug"]!, body),
    "flags.set": ({ actor, p, body }) => telP2.flagsSet(ctx, actor, p["slug"]!, p["key"]!, body),
    "flags.history": ({ actor, p }) => telP2.flagsHistory(ctx, actor, p["slug"]!, p["key"]!),
    "flags.eval": ({ actor, p, body }) => telP2.flagsEval(ctx, actor, p["slug"]!, body),
    "metrics.series": ({ actor, q }) => telP2.metricsSeries(ctx, actor, q),
    "metrics.routes": ({ actor, q }) => telP2.metricsRoutes(ctx, actor, q),
    "metrics.db": ({ actor, q }) => telP2.metricsDb(ctx, actor, q),
    "metrics.vitals": ({ actor, q }) => telP2.metricsVitals(ctx, actor, q),
    "errors.feedback": ({ actor, q }) => telP2.errorsFeedback(ctx, actor, q),
    // The gate's signed protocol (D4): mounted below with the raw body.
    "telemetry.ingest": async () => {
      throw notFound("route");
    },
    "telemetry.gate_config": async () => {
      throw notFound("route");
    },
    "threads.run": ({ actor, p, body }) => w.runThread(ctx, actor, p["id"]!, { for: need(body, "for"), mode: str(body["mode"]) ?? "next" }),
    "threads.override": ({ actor, p, body }) => {
      const run = body["run"], options = body["options"], clear = body["clear_options"];
      if (clear !== undefined && typeof clear !== "boolean") throw invalid("bad_field", "clear_options is true or false");
      if ((run === undefined && options === undefined && !clear) || (run !== undefined && run !== null && (typeof run !== "object" || Array.isArray(run)))) throw invalid("bad_run", "run is a map (adapter, provider, model, effort), or null to take the override off; leave it out to change the options alone");
      if (body["lineage"] !== undefined && typeof body["lineage"] !== "boolean") throw invalid("bad_field", "lineage is true or false");
      return overrideRun(ctx, actor, p["id"]!, { ...(run === undefined ? {} : { run: run as NonNullable<OverrideInput["run"]> | null }), ...(options === undefined ? {} : { options }), clear_options: clear === true, lineage: body["lineage"] === true });
    },
    "threads.unstage": async ({ actor, p }) => {
      await w.unstageRun(ctx, actor, p["id"]!);
      return {};
    },
  };

  const app = new Hono();

  // Every answer carries the page policy (`pagePolicy`), unless its route set a stricter one of its own (a file's sandbox).
  const reports = opts.telemetry ? ` ${new URL(opts.telemetry.dsn).origin}` : "";
  app.use("*", async (c, next) => {
    await next();
    const own = { "content-security-policy": pagePolicy(reports, c.req.path === "/install" || c.req.path === "/cli/"), "x-content-type-options": "nosniff", "referrer-policy": "same-origin" };
    try {
      for (const [k, v] of Object.entries(own)) if (!c.res.headers.has(k)) c.res.headers.set(k, v);
    } catch {} // A WebSocket's answer: its headers cannot change.
  });

  // Every /v1 answer names this server's release, so a CLI or wrapper can tell it is behind (src/cli/update-notice.ts).
  // Set after the route ran, on its answer or its error's; an answer whose headers cannot change (a WebSocket's) keeps none.
  app.use("/v1/*", async (c, next) => {
    const r = await release();
    await next();
    try {
      for (const [k, v] of Object.entries(releaseHeaders(r))) c.res.headers.set(k, v);
    } catch {}
  });

  // Mue's own telemetry (D13): each request continues its caller's trace (`traceparent`, else `sentry-trace`), so an
  // unhandled 500 is reported in the browser's or CLI's trace. Telemetry's own routes get none: a failure there is
  // never reported (no feedback loop through ingest).
  // Mue's own route RED (P2, A10): first, so it times the whole request.
  if (opts.metrics) app.use("*", opts.metrics.middleware);
  const traces = new WeakMap<Request, Trace>();
  const self = opts.telemetry?.client;
  if (self) {
    app.use("*", async (c, next) => {
      if (!c.req.path.startsWith("/v1/telemetry/")) traces.set(c.req.raw, self.continueTrace((name) => c.req.header(name)));
      await next();
    });
  }

  app.onError((err, c) => {
    if (err instanceof Problem) return c.json(err.toJSON(), err.status as 400, { "content-type": "application/problem+json" });
    const code = (err as { code?: string }).code;
    if (code === "40001" || code === "40P01") return c.json(new Problem(409, "retry", "Concurrent change; retry").toJSON(), 409);
    console.error(err);
    const trace = traces.get(c.req.raw);
    if (self && trace) self.captureException(err, { handled: false, trace, tags: { route: `${c.req.method} ${c.req.routePath}` } });
    return c.json(new Problem(500, "internal", "Internal error").toJSON(), 500, { "content-type": "application/problem+json" });
  });

  // Webhooks need the raw body for the signature, so this row is mounted by hand.
  app.post("/hooks/channel/:id", async (c) => {
    const r = await inboundOpen(ctx, c.req.param("id"), c.req.raw.headers, await textOf(c, MAX_PUBLIC_BODY));
    if (r.thread) ctx.wake("ready");
    return c.json(r);
  });
  app.post("/hooks/:secret", async (c) => {
    const r = await inbound(ctx, c.req.param("secret"), c.req.raw.headers, await textOf(c, MAX_PUBLIC_BODY));
    if (r.thread) ctx.wake("ready");
    return c.json(r);
  });

  // Email (ADR 0019): SNS posts JSON with text/plain and signs the raw body; refused before reading when oversized.
  app.post("/email/ses", async (c) => {
    if (Number(c.req.header("content-length") ?? 0) > email.MAX_SNS_BODY) throw new Problem(413, "too_large", "an SNS message is at most 256 KB");
    const body = await textOf(c, email.MAX_SNS_BODY);
    return c.json(await email.snsPost(ctx, body));
  });

  // The gate's signed protocol (ADR 0018, D4): the raw body is what was signed, capped at 1 MB as it streams. Errors
  // answer here and never reach app.onError, so ingest's own failures are never reported to telemetry (D13). These
  // routes are public: the gate is checked (headers, timestamp, registered: no query, no body) before the body is read,
  // and only a request whose signature verified writes the gate's `last_error` (a stranger naming a gate never does).
  // No per-address lockout: an old gate, a skewed neighbour or shared egress would refuse a good gate with it.
  const gateRoute = async (c: Context, run: (verified: (g: GateRow) => void) => Promise<Response>): Promise<Response> => {
    let verifiedId = "";
    try {
      return await run((g) => (verifiedId = g.id));
    } catch (e) {
      if (e instanceof Problem) {
        if (verifiedId) noteGate(ctx, verifiedId, null, `${e.status} ${e.code} on ${c.req.method} ${c.req.path}`);
        return c.json(e.toJSON(), e.status as 400, { "content-type": "application/problem+json", ...(e.status === 503 ? { "retry-after": "1" } : {}) });
      }
      const code = (e as { code?: string }).code;
      if (code === "40001" || code === "40P01") return c.json(new Problem(409, "retry", "Concurrent change; retry").toJSON(), 409);
      console.error("telemetry ingest", e instanceof Error ? e.message : e);
      if (verifiedId) noteGate(ctx, verifiedId, null, `500 internal on ${c.req.method} ${c.req.path}`);
      return c.json(new Problem(500, "internal", "Internal error").toJSON(), 500, { "content-type": "application/problem+json" });
    }
  };
  app.post(INGEST_PATH, (c) => gateRoute(c, async (verified) => {
    const gate = await gateFor(ctx, c.req.raw.headers);
    const body = await textOf(c, MAX_BATCH_BYTES);
    verifyGate(ctx, gate, c.req.raw.headers, body);
    verified(gate);
    const r = await ingest(ctx, c.req.raw.headers, body, gate);
    if (r.emit) ctx.telemetryWake();
    return c.json(r.answer);
  }));
  app.get(GATE_CONFIG_PATH, (c) => gateRoute(c, async (verified) => {
    const gate = await gateOf(ctx, c.req.raw.headers, "");
    verified(gate);
    const config = await gateConfig(ctx, gate);
    const etag = `"${config.version}"`;
    if (c.req.header("if-none-match") === etag) return c.body(null, 304, { etag });
    return c.json(config, 200, { etag });
  }));

  /**
   * The caller's session for a route row. A cookie session mutates only from this origin, with the
   * body type the route takes (JSON, or raw bytes for uploads): no cross-site form posts.
   */
  const sessionFor = async (c: Context, r: (typeof ROUTES)[number], bodyType = "application/json"): Promise<AuthedSession | null> => {
    if (r.auth === "none") return null;
    const header = c.req.header("authorization");
    const cookie = header ? undefined : getCookie(c, "mue_session");
    if (cookie && r.method !== "GET") {
      if (!sameOrigin(c) || !c.req.header("content-type")?.startsWith(bodyType)) {
        throw forbidden("cross-origin request refused");
      }
    }
    const token = header?.replace(/^(Bearer|Claim|Host)\s+/i, "") ?? cookie;
    const session = await authenticate(ctx, token);
    // A lead run acts with its agent's own session and says which wake it runs in (ADR 0009); the session
    // acts with its agent's owner or admin role only in an admitted wake in a restricted channel (ADR 0013, `capped`).
    const wake = c.req.header("mue-lead-wake");
    if (wake && session.pass && wake !== session.pass) throw forbidden("this pass is another wake's");
    if (wake && session.kind === "cli" && !session.pass) await actInWake(ctx, session.actor, wake);
    // A sliding browser session renews its cookie when its expiry moved.
    if (cookie && session.extended) setCookie(c, "mue_session", cookie, cookieOpts(c));
    if (r.auth === "host" && session.kind !== "host") throw forbidden("host token required");
    if (r.auth !== "host" && session.kind === "host") throw forbidden("host tokens only call the host protocol");
    if (r.auth === "admin") {
      // A claim's role counts only in a restricted channel (ADR 0013), judged with its admission.
      const snap = await activeFor(ctx, session.actor);
      if (!adminActor(snap, session.actor)) throw refuse(snap, session.actor, "admins only");
    }
    return session;
  };

  // Files (ADR 0011) carry raw bytes both ways, so their rows are mounted by hand.
  const fileRoute = (id: RouteId) => ROUTES.find((r) => r.id === id)!;
  app.post("/v1/files", async (c) => {
    const session = (await sessionFor(c, fileRoute("files.upload"), "application/octet-stream"))!;
    const target = await files.uploadTarget(ctx, session.actor, { thread: c.req.query("thread") ?? null, channel: c.req.query("channel") ?? null });
    let name: string | undefined;
    try {
      name = decodeURIComponent(c.req.header("x-file-name") ?? "");
    } catch {
      name = undefined;
    }
    const bytes = await files.readCapped(c.req.raw.body, c.req.header("content-length"));
    return c.json(await files.upload(ctx, session.actor, { name: name ?? null, mime: c.req.header("x-file-type") ?? null, bytes, target }));
  });
  app.get("/v1/files/:id", async (c) => {
    const session = (await sessionFor(c, fileRoute("files.get")))!;
    return files.respond(ctx, await files.readable(ctx, session.actor, c.req.param("id")));
  });
  app.get("/v1/claims/:id/files/:file", async (c) => {
    const session = await sessionFor(c, fileRoute("claims.files.get"));
    return files.respond(ctx, await files.forClaim(ctx, hostOf(session), c.req.param("id"), c.req.param("file")));
  });

  // Opening a preview (ADR 0022): a browser follows this link, so every outcome is a page or a redirect, not JSON.
  app.get("/v1/previews/:id/open", async (c) => {
    const id = c.req.param("id");
    c.header("referrer-policy", "no-referrer");
    c.header("cache-control", "no-store");
    try {
      if (!isPreviewId(id)) throw notFound("open preview");
      const session = (await sessionFor(c, ROUTES.find((r) => r.id === "previews.open")!))!;
      return c.redirect(await previews.openPreview(ctx, session, id));
    } catch (e) {
      if (!(e instanceof Problem) || !c.req.header("accept")?.includes("text/html")) throw e;
      // Signed out: the web signs in and goes on to it. A login link opens a page of its own, so the browser remembers for it.
      if (e.status === 401) {
        setCookie(c, NEXT_PREVIEW, id, { ...cookieOpts(c), path: "/login", maxAge: 600 });
        return c.redirect(`/previews/${id}`);
      }
      return c.text(e.code === "not_found" ? "This preview has ended, or you may not open it." : `${e.message}.`, e.status as 404);
    }
  });

  /**
   * Close an open socket once its session ends: at once when its member is suspended or removed, or its sign-in account
   * unlinked or refused by its provider (as soon as the tail says so), else within a minute. Answers how to stop looking.
   */
  const watchSession = (token: string | undefined, memberId: string, close: () => void): (() => void) => {
    const check = () => void authenticate(ctx, token).catch(close);
    const timer = setInterval(check, 60_000);
    const off = opts.tailer?.subscribe((events) => {
      if (events.some((e) => cutsSessions(e.kind) && e.payload?.["member_id"] === memberId)) check();
    });
    // It may have ended after the request was let in and before this looked.
    check();
    return () => (clearInterval(timer), off?.());
  };

  // The tunnel a wrapper opens while it has a live preview (ADR 0022): it is asked for streams by preview ID, and asks for none.
  if (opts.tunnels && opts.upgradeWebSocket) {
    const tunnels = opts.tunnels;
    const tokenOf = (c: Context) => c.req.header("authorization")?.replace(/^Bearer\s+/i, "");
    app.get("/v1/host/tunnel", async (c, next) => {
      if (!ctx.previewDomain) throw new Problem(409, "previews_off", OFF_REASON);
      const session = await authenticate(ctx, tokenOf(c));
      c.set("hostId" as never, hostOf(session) as never);
      c.set("memberId" as never, session.actor.memberId as never);
      await next();
    }, opts.upgradeWebSocket((c) => {
      const token = tokenOf(c);
      const hostId = c.get("hostId" as never) as string;
      const memberId = c.get("memberId" as never) as string;
      let end: ReturnType<Tunnels["attach"]> | null = null;
      let unwatch: (() => void) | undefined;
      return {
        onOpen(_e, ws) {
          const raw = ws.raw as ServerWebSocket;
          end = tunnels.attach(hostId, {
            // 0: it was dropped, and a stream missing a piece is worse than none.
            send: (f) => void (raw.send(f) === 0 && raw.terminate()),
            buffered: () => raw.getBufferedAmount(),
            close: (why) => raw.close(4000, why),
          });
          unwatch = watchSession(token, memberId, () => raw.close(4401, "session ended"));
        },
        onMessage: (e) => end?.receive(e.data),
        onClose() {
          unwatch?.();
          end?.gone();
        },
      };
    }));
  }

  // P3 source-map uploads carry a gzip JSON body under their own caps (8 MB on the wire, 16 MB inflated): mounted by hand.
  app.post(fileRoute("telemetry.sourcemaps_upload").path, async (c) => {
    const session = (await sessionFor(c, fileRoute("telemetry.sourcemaps_upload")))!;
    return c.json(await sourcemaps.uploadSourcemap(ctx, session.actor, c.req.param("slug")!, c.req.raw.body, c.req.header("content-length"), c.req.header("content-encoding")));
  });

  for (const r of ROUTES) {
    if (r.id === "previews.open" || r.id === "hooks.inbound" || r.id === "hooks.inbound.open" || r.id === "email.ses" || r.id.startsWith("files.") || r.id === "claims.files.get" || r.id === "telemetry.ingest" || r.id === "telemetry.gate_config" || r.id === "telemetry.sourcemaps_upload") continue;
    const handler = H[r.id];
    const method = r.method.toLowerCase() as "get" | "post" | "put" | "patch" | "delete";
    app[method](r.path, async (c) => {
      const requestId = newId("rq");
      const started = performance.now();
      const session = await sessionFor(c, r);
      const actor: Actor = session?.actor ?? { memberId: "", sessionKind: "system" };
      const text = r.method === "GET" ? "" : await textOf(c, r.id === "host.connect" ? connect.MAX_ASK_BYTES : r.auth === "none" ? MAX_PUBLIC_BODY : MAX_BODY);
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {}
      const isObject = raw !== null && typeof raw === "object" && !Array.isArray(raw);
      // An empty filter here means every hold, so a body that cannot be read as a filter is refused, not taken as empty.
      if (r.id === "holds.clear" && !isObject && text !== "") throw invalid("bad_body", "the body, when given, is a JSON object with provider or wrapper");
      // A body that is not a JSON object (null, a list, a number) reads as empty, so the route's own checks answer it.
      const body = (isObject ? raw : {}) as Record<string, unknown>;
      const q = Object.fromEntries(new URL(c.req.url).searchParams);
      const key = c.req.header("idempotency-key");
      // Responses carrying credentials (login links, tickets, tokens) are never cached in plaintext.
      const mutating = r.method !== "GET" && !["host.offer", "host.heartbeat", "people.invite", "auth.tickets", "me.agent.setup", "fleet.rotate", "auth.exchange", "auth.code", "host.enrol", "host.connect", "host.agent_session", "secrets.reveal", "claims.secrets", "claims.redeem", "runners.key",
        // A new gate's answer carries its signing secret.
        "telemetry.gate_new",
        // A set's body is the secret's value: its hash is never stored either (a weak value could be guessed from it).
        "secrets.set",
        // A new webhook's answer is its URL and signing secret (`hooks.create`).
        "hooks.create",
        // Query answers carry table data: never kept in the request cache (a retried write may run twice).
        "databases.query", "databases.edit",
        // A new flags key's answer shows its value once.
        "telemetry.key_new"].includes(r.id);
      const bodyHash = sha256(canonical({ path: c.req.path, body }));
      if (mutating && key && session) {
        if (key.length > 128) throw invalid("bad_idempotency_key", "Idempotency-Key is at most 128 bytes");
        const [prev] = await ctx.sql<{ body_hash: string; status: number; response: unknown }[]>`
          select body_hash, status, response from requests where member_id = ${session.actor.memberId} and key = ${key}`;
        if (prev) {
          if (prev.body_hash !== bodyHash) throw invalid("idempotency_mismatch", "This Idempotency-Key was used with a different request");
          return c.json(prev.response as object, prev.status as 200);
        }
      }
      const result = await handler({ c, session, actor, p: c.req.param() as Record<string, string>, q, body });
      if (mutating && key && session) {
        await ctx.sql`insert into requests (member_id, key, request_id, route, body_hash, status, response)
                      values (${session.actor.memberId}, ${key}, ${requestId}, ${r.id}, ${bodyHash}, 200, ${ctx.sql.json((result ?? {}) as never)})
                      on conflict do nothing`;
      }
      if (process.env["MUE_LOG"] !== "0" && r.id !== "host.offer") {
        console.log(JSON.stringify({ rq: requestId, route: r.id, member: session?.actor.memberId ?? null, ms: Math.round(performance.now() - started) }));
      }
      return c.json((result ?? {}) as object);
    });
  }

  // Browser login: a single-use login ticket becomes an HttpOnly session cookie.
  app.get("/login", async (c) => {
    // Only as a page of its own: an image or a frame on another page would sign its reader in as someone else.
    const dest = c.req.header("sec-fetch-dest");
    if (dest && dest !== "document") return c.text("a login link opens as a page", 403);
    const t = c.req.query("t");
    if (!t) return c.text("missing ticket", 400);
    try {
      const r = await redeem(ctx, t, ["login"], "browser", c.req.header("user-agent") ?? null);
      setCookie(c, "mue_session", r.token, cookieOpts(c));
      const next = getCookie(c, NEXT_PREVIEW);
      if (!next || !isPreviewId(next)) return c.redirect("/");
      deleteCookie(c, NEXT_PREVIEW, { path: "/login" });
      return c.redirect(`/v1/previews/${next}/open`);
    } catch (e) {
      return c.html(`<p>${e instanceof Problem ? e.message : "Login failed"}. Ask an admin for a new link (<code>mue ticket login &lt;handle&gt;</code>).</p>`, 401);
    }
  });

  // Signing in with a provider (ADR 0030): off to it, and back, in this browser alone (a sealed cookie). Every outcome lands on a
  // page: Settings when linking an account, else the sign-in page, which says why (`web/sign-in.tsx`).
  const flowCookie = (c: Context) => ({ ...cookieOpts(c), path: "/auth", maxAge: sso.FLOW_SECONDS });
  const signInRefused = (c: Context, e: unknown, linking: boolean) => {
    if (!(e instanceof sso.SignInRefused)) throw e;
    return c.redirect(linking || e.linking ? `/settings?sign_in=${e.reason}` : `/?sign_in=${e.reason}`);
  };
  /** Whoever this browser is signed in as, or nobody. */
  const browserActor = async (c: Context): Promise<Actor | null> => {
    const token = getCookie(c, "mue_session");
    return token ? authenticate(ctx, token).then((s) => s.actor, () => null) : null;
  };
  app.get("/auth/:provider/start", async (c) => {
    c.header("cache-control", "no-store");
    const q = c.req.query(), linking = q["link"] === "1";
    // The provider sends people back to this server's own address, where the cookie must be: go there first, once.
    const home = new URL(ctx.publicUrl).host;
    if (![c.req.header("host"), c.req.header("x-forwarded-host")].includes(home) && q["home"] !== "1") {
      return c.redirect(`${ctx.publicUrl}${c.req.path}?${new URLSearchParams({ ...q, home: "1" })}`);
    }
    try {
      const r = await sso.startSignIn(ctx, c.req.param("provider"), { client: clientOf(c), next: q["next"], ticket: q["t"], choose: q["choose"] === "1", linking, actor: linking ? await browserActor(c) : null });
      setCookie(c, sso.FLOW_COOKIE, r.cookie, flowCookie(c));
      return c.redirect(r.url);
    } catch (e) {
      return signInRefused(c, e, linking);
    }
  });
  app.get("/auth/:provider/callback", async (c) => {
    c.header("cache-control", "no-store");
    const cookie = getCookie(c, sso.FLOW_COOKIE);
    deleteCookie(c, sso.FLOW_COOKIE, { path: "/auth" });
    try {
      const r = await sso.finishSignIn(ctx, c.req.param("provider"), { client: clientOf(c), cookie, search: new URL(c.req.url).search, actor: await browserActor(c), device: c.req.header("user-agent") ?? null });
      if (r.kind === "again") {
        setCookie(c, sso.FLOW_COOKIE, r.cookie, flowCookie(c));
        return c.redirect(r.url);
      }
      if (r.kind === "linked") return c.redirect("/settings?sign_in=linked");
      setCookie(c, "mue_session", r.token, cookieOpts(c));
      return c.redirect(r.next);
    } catch (e) {
      return signInRefused(c, e, false);
    }
  });

  // Finishing a link (ADR 0016): the browser that claimed the code (it holds the cookie) signs in to the platform
  // through the adapter, which says which account it is. `state` is the cookie's hash, so the platform's answer is
  // accepted only in the browser that started it. Every outcome lands on the link page.
  const linkDone = (c: Context, name: string, result: string) => {
    setCookie(c, links.LINK_COOKIE, "", { ...cookieOpts(c), path: `/connectors/${name}/link`, maxAge: 0 });
    return c.redirect(`/link?result=${result}`);
  };
  // A name no connector has is not found, before any cookie is set for its path.
  const unknownConnector = async (c: Context, name: string) =>
    (await active(ctx)).connectors.has(name) ? null : c.json(notFound("connector").toJSON(), 404);
  app.get("/connectors/:name/link", async (c) => {
    const name = c.req.param("name");
    const unknown = await unknownConnector(c, name);
    if (unknown) return unknown;
    const verify = getCookie(c, links.LINK_COOKIE);
    const adapter = opts.connectors?.adapter(name);
    const app = verify ? await links.claimedApp(ctx, name, verify) : null;
    if (!verify || !adapter || !app) return linkDone(c, name, verify && !adapter ? "failed" : "expired");
    return c.redirect(await adapter.signInUrl(app, sha256(verify), `${ctx.publicUrl}/connectors/${name}/link/callback`));
  });
  app.get("/connectors/:name/link/callback", async (c) => {
    const name = c.req.param("name");
    const unknown = await unknownConnector(c, name);
    if (unknown) return unknown;
    const verify = getCookie(c, links.LINK_COOKIE);
    const adapter = opts.connectors?.adapter(name);
    const q = Object.fromEntries(new URL(c.req.url).searchParams);
    const app = verify ? await links.claimedApp(ctx, name, verify) : null;
    if (!verify || !adapter || !app || q["state"] !== sha256(verify)) return linkDone(c, name, "expired");
    const account = await adapter.signedIn(app, q, `${ctx.publicUrl}/connectors/${name}/link/callback`).catch(() => null);
    return linkDone(c, name, account ? await links.linkVerified(ctx, name, verify, account) : "failed");
  });

  // Slack (ADR 0016): each app's events and `/mue`, signed with its own signing secret, and its install redirect.
  app.post("/connectors/slack/events/:app", async (c) => {
    if (!opts.slack) return c.json(notFound("connector").toJSON(), 404);
    // Capped as it streams (declared length or not), before the signature is checked.
    let body: Uint8Array;
    try {
      body = await files.readCapped(c.req.raw.body, c.req.header("content-length"), 1_000_000);
    } catch (e) {
      if (e instanceof Problem && e.status === 413) return c.text("too large", 413);
      throw e;
    }
    return opts.slack.events(c.req.param("app"), c.req.raw.headers, new TextDecoder().decode(body));
  });
  app.get("/connectors/slack/oauth/:app", async (c) =>
    opts.slack ? opts.slack.oauth(c.req.param("app"), Object.fromEntries(new URL(c.req.url).searchParams)) : c.json(notFound("connector").toJSON(), 404));

  // Live sync: the socket only says "these changed"; clients refetch.
  if (opts.tailer && opts.upgradeWebSocket) {
    const tailer = opts.tailer;
    app.get("/v1/sync", async (c, next) => {
      // A browser always says where a socket comes from: only this server's own pages open one. A cookie is a browser's;
      // the CLI's and the voice hub's token comes with no origin.
      if (c.req.header("origin") === undefined ? !!getCookie(c, "mue_session") : !sameOrigin(c)) throw forbidden("cross-origin request refused");
      await next();
    }, opts.upgradeWebSocket(async (c) => {
      let actor: Actor | null = null;
      let off: (() => void) | null = null;
      let unwatch: (() => void) | undefined;
      const token = getCookie(c, "mue_session") ?? c.req.query("token");
      try {
        actor = (await authenticate(ctx, token)).actor;
      } catch {
        actor = null;
      }
      return {
        onOpen(_e, ws) {
          if (!actor) {
            ws.close(4401, "unauthenticated");
            return;
          }
          const a = actor;
          unwatch = watchSession(token, a.memberId, () => ws.close(4401, "session ended"));
          off = tailer.subscribe((events: TailEvent[]) => {
            void (async () => {
              const snap = await active(ctx);
              const threads = new Set<string>();
              const channels = new Set<string>();
              // Huddles whose only change is spend going up (`swarm.spend`, every 2 s while seats run): a view refetches
              // the swarm card alone, not its board.
              const spend = new Set<string>();
              let config = false;
              let inbox = false;
              let content = false;
              // Kill switches have no channel, and every member reads them (ops.kills): a bare flag, no data. A reroute's
              // channel is judged below as any event's; the flag alone says that the list on Operations changed.
              let ops = false;
              for (const e of events) {
                if (e.kind.startsWith("kill.") || e.kind.startsWith("preview.") || e.kind.startsWith("reroute.") || e.kind.startsWith("runner.")) ops = true;
                // A set or cleared secret changes what the Configuration page shows (Not set, version, Rotate): the flag names nothing.
                if (e.kind.startsWith("config.") || e.kind === "secret.set" || e.kind === "secret.deleted") config = true;
                if (e.kind.startsWith("ask.") || e.kind.startsWith("approval.") || e.kind === "thread.exit" || e.kind === "detector.fired" || e.kind.startsWith("signup.")) inbox = true;
                // Every project change (ADR 0009): a sync, a transfer, a conclusion, a reopening, a kind made or unmade.
                if (e.kind === "content.written" || e.kind.startsWith("project.")) content = true;
                // A change in Rolodex (ADR 0024) names nobody: the flag says only to read again what may be read.
                // It can change who waits for a yes in Needs me; the mail that keeps their last contact cannot.
                if (e.kind.startsWith("email.contact_")) {
                  content = true;
                  if (e.kind !== "email.contact_mailed") inbox = true;
                }
                // A lead thread (ADR 0009) is no exception: its events carry its current channel, read like any other.
                if (e.channel_id) {
                  const ch = snap.channels.get(e.channel_id);
                  if (!ch || !visible(snap, a, ch)) continue;
                  if (e.kind === "swarm.spend") {
                    if (e.thread_id) spend.add(e.thread_id);
                    continue;
                  }
                  channels.add(e.channel_id);
                  if (e.thread_id) threads.add(e.thread_id);
                }
              }
              for (const t of threads) spend.delete(t);
              if (threads.size || channels.size || spend.size || config || inbox || content || ops) {
                ws.send(JSON.stringify({ type: "changed", threads: [...threads], channels: [...channels], spend: [...spend], config, content, ops, inbox: inbox || threads.size > 0 }));
              }
            })().catch(() => {});
          });
        },
        onClose() {
          off?.();
          unwatch?.();
        },
      };
    }));
  }

  // /cli/: downloads of the mue CLI with checksums, an install script, the manifest.
  app.get("/install", (c) => c.html(installationPage(ctx.publicUrl)));
  app.get("/install/SKILL.md", (c) => c.text(installationSkill(ctx.publicUrl), 200, { "content-type": "text/plain; charset=utf-8" }));
  // What a person's own agent follows to set up their machine for theirs (ADR 0027): public, with no secret in it.
  app.get("/install/agent.md", async (c) => c.text(agentGuide(ctx.publicUrl, (await active(ctx)).installation.own_agents), 200, { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-cache" }));
  // The operating skill: the same file this repository's agents load (.claude/skills/mue links to it).
  for (const path of ["/skill", "/skill/SKILL.md"]) app.get(path, async (c) => c.text(await Bun.file(SKILL_FILE).text(), 200, { "content-type": "text/plain; charset=utf-8" }));
  const cliDir = new URL("../../dist/cli", import.meta.url).pathname;
  app.get("/cli/manifest.json", async (c) => {
    const f = Bun.file(`${cliDir}/manifest.json`);
    return (await f.exists()) ? new Response(f, { headers: { "content-type": "application/json" } }) : c.json(new Problem(404, "not_found", "no release built; run bun run release").toJSON(), 404);
  });
  app.get("/cli/install.sh", (c) => c.text(`#!/bin/sh
# Install the mue CLI from ${ctx.publicUrl}. Verifies the SHA-256 from the manifest.
set -eu
os=$(uname -s | tr A-Z a-z); arch=$(uname -m)
case "$arch" in x86_64|amd64) arch=x64;; aarch64|arm64) arch=arm64;; esac
name="mue-$os-$arch"
dest="\${MUE_BIN:-$HOME/.local/bin}"
mkdir -p "$dest"
tmp=$(mktemp "$dest/.mue-install.XXXXXX")
trap 'rm -f "$tmp"' EXIT
curl -fsSL "${ctx.publicUrl}/cli/$name" -o "$tmp" || { echo "no build for $os-$arch on this server" >&2; exit 1; }
want=$(curl -fsSL "${ctx.publicUrl}/cli/$name.sha256")
got=$( (sha256sum "$tmp" 2>/dev/null || shasum -a 256 "$tmp") | cut -d' ' -f1)
[ "$want" = "$got" ] || { echo "checksum mismatch" >&2; exit 1; }
chmod 755 "$tmp" && mv "$tmp" "$dest/mue"
echo "installed $dest/mue"
case ":$PATH:" in *":$dest:"*) ;; *) echo "add it to your PATH: export PATH=\\"$dest:\\$PATH\\"";; esac
echo "next: mue login --server ${ctx.publicUrl} --ticket <ticket>   (an admin runs: mue ticket cli-login <you>)"
`));
  app.get("/cli/:name", async (c) => {
    const name = c.req.param("name");
    const sum = /^(mue-[a-z0-9-]+)\.sha256$/.exec(name);
    if (sum) {
      const m = Bun.file(`${cliDir}/manifest.json`);
      const file = (await m.exists()) ? ((await m.json()) as { files: { name: string; sha256: string }[] }).files.find((x) => x.name === sum[1]) : undefined;
      return file ? c.text(file.sha256) : c.json(new Problem(404, "not_found", "no such file").toJSON(), 404);
    }
    if (!/^mue-[a-z0-9-]+$/.test(name)) return c.json(new Problem(404, "not_found", "no such file").toJSON(), 404);
    const f = Bun.file(`${cliDir}/${name}`);
    return (await f.exists()) ? new Response(f, { headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename=${name}` } }) : c.json(new Problem(404, "not_found", "no such file").toJSON(), 404);
  });
  app.get("/cli/", async (c) => {
    const f = Bun.file(`${cliDir}/manifest.json`);
    const m = (await f.exists()) ? ((await f.json()) as { version: string; files: { name: string; sha256: string; bytes: number }[] }) : null;
    const rows = (m?.files ?? []).map((x) => `<tr><td><a href="/cli/${x.name}">${x.name}</a></td><td>${(x.bytes / 1e6).toFixed(0)} MB</td><td><code>${x.sha256}</code></td></tr>`).join("");
    return c.html(`<!doctype html><meta name="viewport" content="width=device-width"><title>mue CLI</title>
<body style="font:14px system-ui;background:#14161a;color:#e6e6e3;max-width:860px;margin:40px auto;padding:0 16px">
<h1>mue CLI ${m ? m.version : "(no release built)"}</h1>
<p><a href="/install">Installation guide</a> · <a href="/install/SKILL.md">Installation skill for agents</a></p>
<p>Install: <code>curl -fsSL ${ctx.publicUrl}/cli/install.sh | sh</code>, then <code>mue login --server ${ctx.publicUrl} --ticket &lt;ticket&gt;</code>. Upgrade: <code>mue upgrade</code>.</p>
<table cellpadding="6">${rows}</table></body>`);
  });

  // The web app: built assets, SPA fallback.
  if (opts.webDir) {
    const dir = opts.webDir;
    app.get("*", async (c) => {
      const path = new URL(c.req.url).pathname;
      if (path.startsWith("/v1/")) return c.json(new Problem(404, "not_found", "no such route").toJSON(), 404);
      const file = Bun.file(`${dir}${path === "/" ? "/index.html" : path}`);
      if (!path.includes("..") && (await file.exists())) {
        return new Response(file, { headers: path.startsWith("/assets/") ? { "cache-control": "public, max-age=31536000, immutable" } : {} });
      }
      return new Response(Bun.file(`${dir}/index.html`), { headers: { "content-type": "text/html; charset=utf-8" } });
    });
  }

  return app;
}

const LOOPBACK = /^(127\.|::1$|::ffff:127\.)/;
/** Whether an address the server listens on is this machine's alone. */
export const isLoopback = (host: string): boolean => host === "localhost" || LOOPBACK.test(host);

/**
 * Who a request comes from, for a per-client limit: the socket peer (Bun's `requestIP`). When that peer is a proxy on
 * this machine (Caddy in front of a Mue bound to loopback), it is the address the proxy appended last
 * to X-Forwarded-For: the entries before it are the client's own words, so they never choose the key.
 */
function clientOf(c: Context): string {
  const peer = (c.env as { requestIP?: (r: Request) => { address: string } | null } | undefined)?.requestIP?.(c.req.raw)?.address;
  if (peer && !LOOPBACK.test(peer)) return peer;
  return c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim() || peer || "direct";
}

/** The relying party for passkeys, from the request as the browser addressed it. */
function rpOf(c: Context) {
  return passkeys.rpFrom({ url: c.req.url, ...(c.req.header("host") ? { host: c.req.header("host")! } : {}), ...(c.req.header("x-forwarded-host") ? { forwardedHost: c.req.header("x-forwarded-host")! } : {}), ...(c.req.header("x-forwarded-proto") ? { forwardedProto: c.req.header("x-forwarded-proto")! } : {}) });
}

/** The session cookie: HttpOnly, Lax, Secure when served over HTTPS, sliding lifetime. */
function cookieOpts(c: Context) {
  const https = c.req.header("x-forwarded-proto") === "https" || new URL(c.req.url).protocol === "https:";
  return { httpOnly: true, sameSite: "Lax" as const, path: "/", maxAge: BROWSER_SECONDS, secure: https };
}

/** A draft is visible to its author and to whoever may read every file it touches (`readable`: draftPathReadable). */
function draftReadable(d: { created_by: string; files: Changes }, actor: Actor, readable: (path: string) => boolean): boolean {
  return d.created_by === actor.memberId || Object.keys(d.files).every(readable);
}

/**
 * Whether `actor` may read a path a draft touches. Its governing channel is found in every tree the path belongs to (the
 * draft's base, plus the revision it produced once applied, or else its candidate tree and the current one), and the
 * current policy decides by that channel's ID (readableConfig's `at`). So a draft that created a restricted channel
 * stays hidden after the channel is removed or moved. An open draft's candidate tree can hold a channel it would
 * create, in neither the current tree nor its base: the current policy judges that channel as the candidate defines
 * it, so a public sub-channel is as readable as its parent and a restricted one stays hidden. A channel in the base but
 * not the current tree was removed since: admins only. The candidate is compiled per call, never cached
 * (`ctx.snapshots` holds revisions only).
 */
async function draftPathReadable(ctx: Ctx, current: Awaited<ReturnType<typeof active>>, actor: Actor, d: Pick<DraftRow, "id" | "base_rev" | "version" | "status" | "applied_rev" | "files">): Promise<(path: string) => boolean> {
  if (adminActor(current, actor)) return () => true;
  const base = await snapshotFor(ctx, d.base_rev);
  if (d.status === "applied" && d.applied_rev) {
    const applied = await snapshotFor(ctx, d.applied_rev);
    return (path) => readableConfig(current, actor, path, base) && readableConfig(current, actor, path, applied);
  }
  let candidate: Snapshot;
  try {
    candidate = compile(`${d.id}@${d.version}`, applyChanges(base.files, d.files));
  } catch {
    return () => false; // A candidate that no longer compiles has no governing channel to judge by: admins only.
  }
  const created = (id: string) => (base.channels.has(id) ? undefined : candidate.channels.get(id));
  return (path) => readableConfig(current, actor, path, base) && readableConfig(current, actor, path, candidate, created) && readableConfig(current, actor, path, current);
}

/** A draft's expectations as `actor` may see them: a move's guards can name a base they may not read (ADR 0007). */
function shownExpect(snap: Awaited<ReturnType<typeof active>>, actor: Actor, expect: Expect | null | undefined): Expect {
  return Object.fromEntries(Object.entries(expect ?? {}).filter(([p]) => readableConfig(snap, actor, p.endsWith("/") ? `${p}channel.yaml` : p)));
}
