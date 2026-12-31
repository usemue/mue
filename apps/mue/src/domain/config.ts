// The configuration compiler: a complete file bundle in, an immutable snapshot out.
// Pure: no database, no clock. The server caches snapshots by revision ID only (a draft's candidate tree is compiled per request).
import {
  AttentionFile, BaseFile, ChannelFile, ConnectorsFile, RunnersFile, EmailFile, EmailRoutesFile, GRANT_KEYS, InstallationFile, LeadTemplateMeta, MemberFile, ReposFile, SecretsFile, TaxonomyFile, TeamsFile, type SecretDef,
  decode, type AccessSpec, type AdapterKind, type ExitSpec, type GrantKey, type MemberFile as MemberFileT,
  type OpsSpec, type ProcessSpec, type SuccessorSpec, type TranscriptLevel,
} from "../schema/config.ts";
import { borrow, parse as parseYaml, sizeOf, VALUE, type Borrowed } from "./config-yaml.ts";
import { compileDatabases, type Database } from "./databases.ts";
import { buildTable, DCV_LOCALS, EMAIL_LOCAL, patternLive, splitPattern, type EmailRoute, type RouteTable } from "./email-routes.ts";
import { compileEnvironments, type Environment, lacksWorktree, prepareScript } from "./environments.ts";
import { compileTelemetry } from "./telemetry.ts";
import type { TelemetryPolicy } from "../telemetry/protocol.ts";
import type { TagGroupDecl } from "./doc-tags.ts";
import { compileEmails, compileSso, type SsoProvider } from "./sso.ts";
import { COMPANY, DEFAULT_GROUPS, ROLE, slug, type ContactGroup } from "./rolodex.ts";
import { sha256 } from "./ids.ts";
import { BUILTIN_LEAD } from "./lead-default.ts";
import type { Reroute } from "./reroute.ts";
import { DEVIN_MODEL, DEVIN_MODES, effectiveRun, hashedProcess, type LeadRun, readLeadRun, readRun, SERVER_ADAPTERS, stepEnvironment, type Run, wholeAmount } from "./runs.ts";
import { RUNTIME_MODES } from "./runtime-mode.ts";

export type Files = Record<string, string>;

export interface Member extends MemberFileT {
  handle: string;
}

export interface Channel {
  id: string;
  path: string; // "dev/implement"
  file: string; // "channels/dev/implement/channel.yaml"
  parentId: string | null;
  title: string;
  description: string;
  status: string;
  process: ProcessSpec;
  processId: string;
  prompt: string; // rendered process text: prompt + policies
  ops: Required<Pick<OpsSpec, "priority" | "dispatch" | "paused" | "on_lost" | "lost_after" | "order">> & OpsSpec;
  grants: Record<GrantKey, string[]>;
  restricted: boolean;
  sensitive: boolean;
  capabilities: string[];
  /** access.secrets, inherited down the tree unless set (the channel's allow-list). */
  secretNames: string[];
  /** `process.run`, decoded (ADR 0023); null when no agent runs here. */
  run: Run | null;
  runKey: string | null;
  runWorkspace: string;
  /** process.transcript, `maximum` when absent (ADR 0006). A sensitive tree keeps none: see `runTranscript`. */
  transcript: TranscriptLevel;
  /** process.experiment, resolved (ADR 0008): this channel is a router and never holds a thread. */
  experiment: Experiment | null;
  /** `project:`, inherited down the tree (`none` clears it): the slug new threads here are tagged with (ADR 0009). */
  project: string | null;
  /** A reroute's agents (member IDs, ADR 0023): the only ones that hold `work` here while it is on. People keep the grant's. */
  workAgents?: readonly string[];
}

export interface ExperimentArm {
  id: string;
  /** The arm's entry channel. */
  channelId: string;
  weight: number;
  /** The arm channel set: every channel the entry reaches over static same-lineage routes, stopping at the
   *  out label, at `out.to` and at routers. Membership, escapes and report access all use this one set. */
  channels: string[];
}

export interface Experiment {
  salt: string;
  status: "running" | "paused" | "concluded";
  winner: string | null;
  arms: ExperimentArm[];
  /** Where the out label leads: an arm's closing successor is created here. */
  toId: string;
}

/** A compiled successor. `closes` is set by the compiler only (ADR 0008): the successor named `<router>/out`,
 *  rewritten to `out.to`; creating it closes the lineage's open segment in that router. Authors cannot write it. */
export type CompiledSuccessor = SuccessorSpec & { closes?: string };

/** A lead template (ADR 0009): `policies/leads/<name>.md`. `body` is the lead's standing prompt. */
export interface LeadTemplate { name: string; title: string; description: string; body: string; model?: string; effort?: string; run?: LeadRun; /** The server's own `default`, when the configuration has none. */ builtin?: boolean }

export interface Team { title: string; owner_channel?: string; /** handle (ADR 0005) */ manager?: string }

/** How long `own_agents.setup_guidance` may be, in characters. */
const MAX_GUIDANCE = 4_000;

export interface Snapshot {
  rev: string;
  files: Files;
  channels: Map<string, Channel>;
  byPath: Map<string, string>;
  members: Map<string, Member>;
  byHandle: Map<string, string>;
  /** Org structure (ADR 0004, 0005): member id -> every member below them (direct and indirect), by `manager:` lines and team managers. */
  reports: Map<string, string[]>;
  teams: Map<string, Team>;
  hidden: Map<string, string[]>; // member id -> hidden channel ids
  installation: { name: string; default_owner?: string; resolver?: string; leads?: string; own_agents?: { kinds: readonly string[]; policy?: "local_only" | "local_first" | "cloud"; setup_guidance?: string; hosted?: { runner: string; budget: { max: number | "unlimited"; warn_at?: number } } } };
  /** Sign-in providers by name (`auth:` in ops/installation.yaml, ADR 0030). */
  sso: Map<string, SsoProvider>;
  /** Lead templates by name (ADR 0009). */
  leadTemplates: Map<string, LeadTemplate>;
  skill: Files; // skills/mue/** bundle
  /** `databases/<name>.yaml` by name (ADR 0012). */
  databases: Map<string, Database>;
  /** `environments/<name>/` by name (ADR 0029): the valid ones. A mistake is refused before it is stored, but an older server took any. */
  environments: Map<string, Environment>;
  /** `telemetry/<slug>.yaml` by project slug (ADR 0018, D11). A project with no file runs with `defaultPolicy`. */
  telemetry: Map<string, TelemetryPolicy>;
  secrets: Map<string, SecretDef & { var: string }>;
  remotes: { repo: "workspace" | "config"; name: string; url: string }[];
  /** Content path rules, most general first: `path` ends with "/" for a folder. */
  pathRules: { repo: string; path: string; read?: string[]; edit?: string[] }[];
  /** The Docs library's declared tag groups, in order (`docs: tags:` in taxonomy/tags.yaml). */
  docTags: TagGroupDecl[];
  /** Rolodex's tag groups, in order, the address globs it leaves out, and the handles of the agents that write in it themselves (`contacts:` in taxonomy/tags.yaml, ADR 0024). */
  contacts: { groups: ContactGroup[]; ignore: string[]; agents: string[] };
  /** Chat connectors by name (`ops/connectors.yaml`, ADR 0016). */
  connectors: Map<string, Connector>;
  /** Cloud accounts this server runs project leads and work on, by name (`ops/runners.yaml`, ADR 0028). */
  runners: Map<string, Runner>;
  /** Email (`ops/email.yaml`, ADR 0019, and its routing table, ADR 0021), or null when the installation has none. */
  email: EmailSetup | null;
  /** The active reroutes by channel ID, when this snapshot's channels are read under them (`overlay`, ADR 0023). */
  reroutes?: ReadonlyMap<string, Reroute>;
  /** The same revision as configured, without `reroutes` (`configOf`). */
  base?: Snapshot;
}

/** The installation's email setup (ADR 0019), defaults filled in, with its routing table (ADR 0021). */
export interface EmailSetup {
  domain: string;
  /** `<inbound_subdomain>.<domain>`, or `<domain>` when inbound_subdomain is empty: where mail to channels arrives (its MX), and the replies' plus-addresses. */
  inbound: string;
  region: string;
  bucket: string;
  /** Ends with `/`. */
  prefix: string;
  inbound_topic: string;
  events_topic: string;
  configuration_set: string;
  secret: string | null;
  limits: { per_address_minute: number; per_sender_hour: number; max_bytes: number };
  /** Where mail to each local part lands (`ops/email/<domain>.yaml`, or a revision's legacy `ops.email` keys). */
  routes: RouteTable;
}

/** The routing table's file for an email domain (ADR 0021). */
export const emailRoutesFile = (domain: string) => `ops/email/${domain}.yaml`;

/** The largest message Mue takes (ADR 0019): SES's own receiving limit is 40 MB; files take at most 25 MB. */
export const EMAIL_MAX_BYTES = 25 * 1024 * 1024;
/** A DNS domain name, lower case: LDH labels, an alphabetic or IDN (punycode) TLD. Email addresses use it too. */
export const DOMAIN_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

/**
 * A chat connector's app (ADR 0016), bound to one lead: a kind (`kind`: each outside thread starts an instance) or a
 * standing project (`project`, whose one outside channel is `home_channel`).
 */
export type ConnectorApp = { name: string; secret: string } & (
  | { kind: string; project?: never; home_channel?: never; reaction_emoji?: never;
      /** Watched outside channels: whether a new thread there starts an instance without a mention. */
      new_threads: Record<string, boolean>;
      /** Direct messages to the app go to the sender's own live instance (ADR 0026). */
      dm: boolean }
  | { project: string; home_channel: string; reaction_emoji: string; kind?: never; new_threads?: never; dm?: never }
);

export interface Connector {
  name: string;
  /** The secret holding the platform's app-configuration refresh token, if any. */
  config_token?: string;
  apps: Map<string, ConnectorApp>;
}

/** A cloud account this server runs project leads and work on (ADR 0028), defaults filled in. */
export interface Runner {
  name: string;
  adapter: AdapterKind;
  secret: string;
  base_url: string | null;
  /** Member IDs. */
  agents: string[];
  /** `modes`: a Devin runner's alone, the default first. */
  runs: { model: string; efforts: string[]; modes?: string[] }[];
  workspaces: string[];
  /** The vendor's ID of the environment a computer is made from when the channel names none; empty: none, which only a Devin runner may have. */
  environment: string;
  /** The vendor's IDs, by the names a channel's `run.environment` uses. */
  environments: Readonly<Record<string, string>>;
  runtime_mode: string;
  /** Null: no limit. */
  capacity: number | null;
  /** The most all that it runs spends in a calendar month, or null: no limit. */
  max_budget: number | null;
  /** How many work claims it runs at once, and the most each spends (null: no limit). Null: it takes no work. */
  work: { capacity: number | null; max: number | null } | null;
}

/** The runner that runs this agent's leads, if one does: at most one (`compileRunners`). */
export const runnerOf = (snap: Pick<Snapshot, "runners">, agentId: string): Runner | undefined =>
  [...snap.runners.values()].find((r) => r.agents.includes(agentId));

/**
 * The runner of people's own agents without a machine (`own_agents.hosted`, ADR 0027), while the policy has any there:
 * under `local_only` nobody's is.
 */
export const hostedOn = (snap: Pick<Snapshot, "runners" | "installation">): Runner | undefined => {
  const own = snap.installation.own_agents;
  return own?.hosted && (own.policy ?? "local_only") !== "local_only" ? snap.runners.get(own.hosted.runner) : undefined;
};

/** Every person's own agent (ADR 0027), by ID. */
export const ownAgentIds = (snap: Pick<Snapshot, "members">): string[] => [...snap.members.values()].filter((m) => m.own_agent_of !== undefined).map((m) => m.id);

/** How a person's own agent came to run in the cloud: by `policy: cloud`, or an administrator's approval. `ended`: an administrator took it back. */
export type Hosting = "policy" | "approved" | "ended";
/** Whether it may still run there, under the policy as it is now. */
export const stillHosted = (snap: Pick<Snapshot, "runners" | "installation">, hosting: Hosting | null | undefined): boolean =>
  !!hostedOn(snap) && (hosting === "approved" || (hosting === "policy" && snap.installation.own_agents?.policy === "cloud"));

export class ConfigError extends Error {
  constructor(public readonly invalid: { path: string; message: string }[]) {
    super(shortened(invalid).map((i) => `${i.path}: ${i.message}`).join("\n"));
  }
}

/**
 * Problems to show: a message quotes what a file says, and one long name may be quoted in thousands, so long ones are
 * cut, and so is the list.
 */
export function shortened(list: { path: string; message: string }[]): { path: string; message: string }[] {
  const cut = (s: string) => (s.length > 1_000 ? `${s.slice(0, 1_000)}…` : s);
  const out = list.slice(0, 1_000).map((i) => ({ path: cut(i.path), message: cut(i.message) }));
  return list.length > out.length ? [...out, { path: "", message: `and ${list.length - out.length} more problems` }] : out;
}

const LATER_PHASE: Record<string, string> = {
  intake: "E0", exempt: "E0", critical: "E0", set: "E0", duplicate_of: "E0", aliases: "E1",
  retired: "E1", observe: "E2", max_pin_age: "E1", guards: "E3", requires: "E3",
};

const DEFAULT_OPS = { priority: 30000, dispatch: "auto", paused: false, on_lost: "hold", lost_after: "30m", order: "pile" } as const;

function findLaterPhaseKeys(value: unknown, path: string, out: { path: string; message: string }[]): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  for (const [k, v] of Object.entries(value)) {
    const phase = LATER_PHASE[k];
    if (phase) out.push({ path, message: `key '${k}' is phase ${phase}; not available in the first build` });
    findLaterPhaseKeys(v, path, out);
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Deep-merge maps, replace lists and scalars. */
export function deepMerge(base: unknown, over: unknown): unknown {
  if (isPlainObject(base) && isPlainObject(over)) {
    const out: Record<string, unknown> = { ...base };
    for (const [k, v] of Object.entries(over)) out[k] = k in base ? deepMerge(base[k], v) : v;
    return out;
  }
  return over === undefined ? base : over;
}

export function dirname(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}

/** A configuration file path a change may name (config.drafts.create and update refuse others with `bad_path`). */
export function validConfigPath(p: string): boolean {
  return /^[a-z0-9_][a-zA-Z0-9_./-]*$/.test(p) && !p.includes("..") && !p.endsWith("/");
}

/** Resolve a relative logical path against a directory, refusing escapes. */
export function joinPath(dir: string, rel: string): string {
  const parts = rel.startsWith("/") ? [] : dir.split("/").filter(Boolean);
  for (const seg of rel.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) throw new Error(`path escapes the bundle: ${rel}`);
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join("/");
}

/** Canonical JSON: sorted keys, so formatting never changes a hash. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isPlainObject(v)) {
    return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

export function contentHash(files: Files): string {
  return sha256(canonical(files));
}

/** How long a worker class's ephemeral wrapper may go unheard before the sweeper prunes it (ADR 0014). */
export const fleetOfflineAfter = (m: Pick<Member, "fleet">): string => m.fleet?.offline_after ?? "2h";

export function parseDuration(s: string): number {
  const m = /^(\d+(?:\.\d+)?)(s|m|h|d)$/.exec(s.trim());
  if (!m) throw new Error(`invalid duration '${s}' (use 30s, 5m, 24h, 7d)`);
  const n = Number(m[1]);
  return n * { s: 1, m: 60, h: 3600, d: 86400 }[m[2] as "s" | "m" | "h" | "d"] * 1000;
}

function readYaml(files: Files, path: string, borrowed: Borrowed | undefined): unknown {
  const text = files[path];
  if (text === undefined) throw new Error(`missing file ${path}`);
  return parseYaml(text, borrowed) ?? {};
}

/** The topmost sensitive ancestor of a channel, or null: the boundary nothing crosses. */
export function sensitiveRoot(snap: Pick<Snapshot, "channels">, ch: Channel): string | null {
  if (!ch.sensitive) return null;
  let cur: Channel = ch;
  while (cur.parentId) {
    const parent = snap.channels.get(cur.parentId);
    if (!parent?.sensitive) break;
    cur = parent;
  }
  return cur.id;
}

type TranscriptRule = Pick<Channel, "sensitive" | "transcript">;
/**
 * A run's transcript rule (ADR 0006), one for the offer and the upload so they cannot drift: the run
 * is sensitive when its channel is, now (`active`) or at the thread's pinned revision; a sensitive run
 * keeps the summary only, whatever the channel says; otherwise the pinned channel's level.
 */
export function runTranscript(active: TranscriptRule | undefined, pinned: TranscriptRule | undefined): { sensitive: boolean; level: TranscriptLevel } {
  const sensitive = !!active?.sensitive || !!pinned?.sensitive;
  return { sensitive, level: sensitive ? "none" : pinned?.transcript ?? active?.transcript ?? "maximum" };
}

/** Resolve a channel reference (id, absolute path, or path relative to `fromPath`). */
export function resolveChannelRef(snap: Pick<Snapshot, "channels" | "byPath">, fromPath: string, ref: string): string | null {
  if (ref.startsWith("ch_")) return snap.channels.has(ref) ? ref : null;
  let path: string;
  try {
    path = ref.startsWith("/") ? joinPath("", ref) : ref.startsWith(".") ? joinPath(fromPath, ref) : ref;
  } catch {
    return null;
  }
  return snap.byPath.get(path) ?? null;
}

/**
 * The channel a project's lead thread lives in (ADR 0009): the channel its `project.yaml` names in `lead_channel:`, else
 * the installation's `leads:`. Undefined when that does not resolve, or is an experiment router: a declared lead
 * channel that no longer resolves never falls back to `leads:`.
 */
export function leadChannel(snap: Pick<Snapshot, "channels" | "byPath" | "installation">, declared: string | null | undefined): Channel | undefined {
  const ref = declared ?? snap.installation.leads;
  const id = ref ? resolveChannelRef(snap, "", ref) : null;
  const ch = id ? snap.channels.get(id) : undefined;
  return ch && !ch.experiment ? ch : undefined;
}

/**
 * `fresh`: the bundle is new configuration being accepted (a draft, validate, a merge), not a stored revision: shapes
 * only old revisions may hold are refused (a channel's `ops.email`, ADR 0021; a `process.run` that names no `adapter`,
 * ADR 0023; a database's Unix socket `host`, ADR 0012; a mistake under `environments/`, or a run's `environment`
 * that is not defined there, ADR 0029) where it adds or changes them against `prior`, the revision it would replace.
 * Stored revisions always compile as they did.
 */
export function compile(rev: string, files: Files, o: { fresh?: boolean; prior?: Snapshot } = {}): Snapshot {
  const invalid: { path: string; message: string }[] = [];
  // A stored revision is not counted: it still compiles.
  const borrowed: Borrowed | undefined = o.fresh ? { size: 0 } : undefined;
  const attempt = <T>(path: string, fn: () => T): T | undefined => {
    try {
      return fn();
    } catch (e) {
      invalid.push({ path, message: e instanceof Error ? e.message.replace(/^SchemaError\(|\)$/g, "") : String(e) });
      return undefined;
    }
  };

  // People, installation.
  const members = new Map<string, Member>();
  const byHandle = new Map<string, string>();
  const hidden = new Map<string, string[]>();
  for (const path of Object.keys(files).sort()) {
    const m = /^people\/members\/([a-z0-9][a-z0-9-]*)\.yaml$/.exec(path);
    if (!m) continue;
    const raw = attempt(path, () => readYaml(files, path, borrowed));
    const file = raw === undefined ? undefined : attempt(path, () => decode(MemberFile, raw));
    if (!file) continue;
    const handle = m[1]!;
    if (!file.id.startsWith("mb_")) invalid.push({ path, message: "id must start with mb_" });
    if (members.has(file.id)) invalid.push({ path, message: `duplicate member id ${file.id}` });
    members.set(file.id, { ...file, handle });
    byHandle.set(handle, file.id);
  }
  const teams = new Map<string, Team>();
  if (files["people/teams.yaml"] !== undefined) {
    const t = attempt("people/teams.yaml", () => decode(TeamsFile, readYaml(files, "people/teams.yaml", borrowed)));
    for (const [name, v] of Object.entries(t?.teams ?? {})) {
      teams.set(name, { title: v.title ?? name, ...(v.owner_channel ? { owner_channel: v.owner_channel } : {}), ...(v.manager ? { manager: v.manager } : {}) });
      if (v.manager && !byHandle.has(v.manager)) invalid.push({ path: "people/teams.yaml", message: `team '${name}': unknown manager '${v.manager}'` });
    }
  }
  const ownAgents = new Map<string, string>();
  for (const mem of members.values()) {
    for (const team of mem.teams ?? []) {
      if (!teams.has(team)) invalid.push({ path: `people/members/${mem.handle}.yaml`, message: `unknown team '${team}'` });
    }
    if (mem.steward && !byHandle.has(mem.steward)) {
      invalid.push({ path: `people/members/${mem.handle}.yaml`, message: `unknown steward '${mem.steward}'` });
    }
    if (mem.manager && !byHandle.has(mem.manager)) {
      invalid.push({ path: `people/members/${mem.handle}.yaml`, message: `unknown manager '${mem.manager}'` });
    }
    if (mem.own_agent_of !== undefined) {
      const where = `people/members/${mem.handle}.yaml`;
      const person = members.get(byHandle.get(mem.own_agent_of) ?? "");
      if (person?.kind !== "human") invalid.push({ path: where, message: `own_agent_of: '${mem.own_agent_of}' is not a person here` });
      if (mem.kind !== "agent" || mem.role !== "member" || mem.fleet) invalid.push({ path: where, message: "own_agent_of: a person's own agent is an agent with the member role, and no worker class (fleet:)" });
      const other = ownAgents.get(mem.own_agent_of);
      if (other) invalid.push({ path: where, message: `own_agent_of: @${mem.own_agent_of} has an own agent already (@${other})` });
      else ownAgents.set(mem.own_agent_of, mem.handle);
    }
    if (mem.fleet) {
      const where = `people/members/${mem.handle}.yaml`;
      if (mem.kind !== "agent") invalid.push({ path: where, message: "fleet: only an agent is a worker class" });
      if (mem.role !== "member") invalid.push({ path: where, message: "fleet: a worker class has the member role (never owner or admin)" });
      if (!Number.isSafeInteger(mem.fleet.max) || mem.fleet.max < 1) invalid.push({ path: where, message: `fleet.max is a whole number of at least 1 (got ${mem.fleet.max})` });
      try {
        const ms = parseDuration(fleetOfflineAfter(mem));
        if (ms < 60_000) invalid.push({ path: where, message: "fleet.offline_after is at least 1m" });
        // Enrolment stores it as whole seconds in a Postgres int: refused here, never an error at enrolment.
        else if (Math.round(ms / 1000) > 2_147_483_647) invalid.push({ path: where, message: "fleet.offline_after is at most 24855d" });
      } catch (e) {
        invalid.push({ path: where, message: `fleet.offline_after: ${(e as Error).message}` });
      }
    }
    if (mem.work_filter && mem.kind !== "agent") invalid.push({ path: `people/members/${mem.handle}.yaml`, message: "work_filter narrows an agent's offers: only an agent has one" });
    for (const r of mem.work_filter ?? []) {
      const rule = typeof r === "string" ? { channel: r } : r;
      if (!rule.channel.trim()) invalid.push({ path: `people/members/${mem.handle}.yaml`, message: "work_filter: a rule needs a channel glob" });
      if (rule.led_by !== undefined && !byHandle.has(rule.led_by.replace(/^@/, ""))) {
        invalid.push({ path: `people/members/${mem.handle}.yaml`, message: `work_filter: unknown led_by '${rule.led_by}'` });
      }
    }
  }
  compileEmails(members.values(), invalid);
  const reports = orgReports(members, byHandle, teams, invalid);
  for (const path of Object.keys(files)) {
    const m = /^people\/attention\/([a-z0-9][a-z0-9-]*)\.yaml$/.exec(path);
    if (!m) continue;
    const a = attempt(path, () => decode(AttentionFile, readYaml(files, path, borrowed)));
    const id = byHandle.get(m[1]!);
    if (!id) invalid.push({ path, message: `no member '${m[1]}'` });
    else hidden.set(id, [...(a?.hidden_channels ?? [])]);
  }
  if (members.size > 0 && ![...members.values()].some((x) => x.role === "owner")) {
    invalid.push({ path: "people/members", message: "at least one owner is required" });
  }
  const installation = files["ops/installation.yaml"] !== undefined
    ? attempt("ops/installation.yaml", () => decode(InstallationFile, readYaml(files, "ops/installation.yaml", borrowed))) ?? {}
    : {};

  // Channels: read files, resolve bases, build the tree.
  interface Raw { file: string; path: string; data: ReturnType<typeof decode<ChannelFile>> }
  const raws: Raw[] = [];
  const bases: Bases = new Map();
  for (const file of Object.keys(files).sort()) {
    const m = /^channels\/(.+)\/channel\.yaml$/.exec(file);
    if (!m) continue;
    const raw = attempt(file, () => readYaml(files, file, borrowed));
    if (raw === undefined) continue;
    const later: { path: string; message: string }[] = [];
    findLaterPhaseKeys(raw, file, later);
    if (later.length) {
      invalid.push(...later);
      continue;
    }
    const merged = attempt(file, () => resolveExtends(files, file, raw, new Set([file]), bases, borrowed).value);
    if (merged === undefined) continue;
    const data = attempt(file, () => decode(ChannelFile, merged));
    if (data) raws.push({ file, path: m[1]!, data });
  }

  const byPath = new Map<string, string>();
  const ids = new Set<string>();
  for (const r of raws) {
    if (!r.data.id.startsWith("ch_")) invalid.push({ path: r.file, message: "id must start with ch_" });
    if (ids.has(r.data.id)) invalid.push({ path: r.file, message: `duplicate channel id ${r.data.id}` });
    ids.add(r.data.id);
    byPath.set(r.path, r.data.id);
  }

  const channels = new Map<string, Channel>();
  // Parents first: sort by depth so inheritance sees resolved parents.
  raws.sort((a, b) => a.path.split("/").length - b.path.split("/").length || a.path.localeCompare(b.path));
  for (const r of raws) {
    let parentId: string | null = null;
    for (let p = dirname(r.path); p; p = dirname(p)) {
      const id = byPath.get(p);
      if (id) {
        parentId = id;
        break;
      }
    }
    const parent = parentId ? channels.get(parentId) : undefined;
    const process = r.data.process ?? {};
    const ops = inheritOps(parent, r.data.ops ?? {});
    const access: AccessSpec = r.data.access ?? {};
    const restricted = (parent?.restricted ?? false) || (access.restricted ?? false);
    const sensitive = (parent?.sensitive ?? false) || (access.sensitive ?? false);
    if (parent?.sensitive && access.sensitive === false) {
      invalid.push({ path: r.file, message: "access.sensitive cannot be unset below a sensitive channel" });
    }
    // What a channel takes from its parent counts as what it takes from a base. Past the limit it takes nothing, and
    // the configuration is refused.
    const lists = parent ? [parent.secretNames, ...GRANT_KEYS.map((k) => parent.grants[k])] : [];
    const giver = !borrowed || attempt(r.file, () => (borrow(borrowed, lists.reduce((n, l) => n + VALUE * l.length, 0)), true)) ? parent : undefined;
    const grants = {} as Record<GrantKey, string[]>;
    for (const key of GRANT_KEYS) {
      const own = access.grants?.[key];
      grants[key] = own ? [...own] : giver ? [...giver.grants[key]] : key === "read" || key === "post" || key === "reply" ? ["role:member"] : [];
    }
    if (restricted) for (const key of GRANT_KEYS) if (key !== "work" && key !== "overflow") grants[key] = ["role:admin"];
    const ownProject = r.data.project;
    if (ownProject !== undefined && ownProject !== "none" && !PROJECT_SLUG.test(ownProject)) {
      invalid.push({ path: r.file, message: `project '${ownProject}' must be a project slug (lower-case letters, digits and dashes) or none` });
    }
    const project = ownProject === undefined ? parent?.project ?? null : ownProject === "none" ? null : ownProject;

    const dir = dirname(r.file);
    const assets: Record<string, string> = {};
    let prompt = "";
    const addAsset = (rel: string, what: string): string => {
      const p = joinPath(dir, rel);
      const text = files[p];
      if (text === undefined) {
        invalid.push({ path: r.file, message: `${what} '${rel}' not found (${p})` });
        return "";
      }
      assets[p] = text;
      return text;
    };
    if (process.prompt) prompt = addAsset(process.prompt, "prompt");
    for (const pol of process.policy ?? []) prompt += `\n\n${addAsset(pol, "policy")}`;
    if (process.script) addAsset(process.script, "script");
    if (process.run && process.script) invalid.push({ path: r.file, message: "process.run and process.script are mutually exclusive" });
    if (process.script && !process.on_error) invalid.push({ path: r.file, message: "process.script requires on_error.channel" });
    if (process.prompt && !process.run) invalid.push({ path: r.file, message: "process.prompt requires process.run" });

    const read = process.run ? readRun(process.run) : null;
    for (const message of read?.problems ?? []) invalid.push({ path: r.file, message });
    if (o.fresh && process.run && process.run.adapter === undefined && canonical(o.prior?.channels.get(r.data.id)?.process.run) !== canonical(process.run)) {
      invalid.push({ path: r.file, message: "process.run must name its adapter (ADR 0023): adapter: t3code for a run in T3 Code. An installation admin adds it to every channel at once with mue config-adapters" });
    }
    const run = read?.run ?? null;
    channels.set(r.data.id, {
      id: r.data.id,
      path: r.path,
      file: r.file,
      parentId,
      title: r.data.title,
      description: r.data.description ?? "",
      status: r.data.status ?? "in_progress",
      process,
      processId: sha256(canonical({ process: hashedProcess(process), assets })),
      prompt: prompt.trim(),
      ops,
      grants,
      restricted,
      sensitive,
      capabilities: [...(access.capabilities ?? [])],
      secretNames: [...(access.secrets ?? giver?.secretNames ?? [])],
      run,
      runKey: process.script ? "script" : run ? effectiveRun(run).key : null,
      runWorkspace: process.script ? "_none" : run?.workspace ?? "_none",
      transcript: process.transcript ?? "maximum",
      experiment: null,
      project,
    });
  }

  // Secrets: definitions and grants only, never values.
  const secrets = new Map<string, SecretDef & { var: string }>();
  if (files["secrets.yaml"] !== undefined) {
    const defs = attempt("secrets.yaml", () => decode(SecretsFile, readYaml(files, "secrets.yaml", borrowed))) ?? {};
    for (const [name, def] of Object.entries(defs)) {
      if (!SECRET_NAME.test(name)) invalid.push({ path: "secrets.yaml", message: `secret name '${name}': lower-case words and dashes` });
      if (def.delivery === "egress" || def.delivery === "broker") invalid.push({ path: "secrets.yaml", message: `${name}: delivery '${def.delivery}' is not available yet (env or server)` });
      if (def.delivery === "server") {
        // Only Mue itself reads it: what would hand it to a run or a person contradicts that.
        for (const k of ["use", "reveal"] as const) if (def.grants?.[k]?.length) invalid.push({ path: "secrets.yaml", message: `${name}: delivery 'server' takes no ${k} grant: only Mue itself uses the value` });
        for (const k of ["agent_visible", "script_env"] as const) if (def[k]) invalid.push({ path: "secrets.yaml", message: `${name}: delivery 'server' takes no ${k}: no run gets the value` });
      }
      for (const [k, list] of Object.entries(def.grants ?? {})) {
        for (const p of list ?? []) if (!PRINCIPAL.test(p) || (p.startsWith("member:") && !byHandle.has(p.slice(7)))) invalid.push({ path: "secrets.yaml", message: `${name}: grant ${k}: invalid principal '${p}'` });
      }
      const v = def.var ?? secretVar(name);
      if (!SECRET_VAR.test(v)) invalid.push({ path: "secrets.yaml", message: `${name}: var '${v}' is not a valid environment variable name` });
      secrets.set(name, { ...def, var: v });
    }
  }

  const sso = compileSso(installation.auth?.providers ?? {}, teams, secrets, (message) => invalid.push({ path: "ops/installation.yaml", message }));

  const pathRules: Snapshot["pathRules"] = [];
  const docTags: Snapshot["docTags"] = [];
  const contacts: Snapshot["contacts"] = { groups: [...DEFAULT_GROUPS], ignore: [], agents: [] };
  if (files["taxonomy/tags.yaml"] !== undefined) {
    const tax = attempt("taxonomy/tags.yaml", () => decode(TaxonomyFile, readYaml(files, "taxonomy/tags.yaml", borrowed))) ?? {};
    for (const [key, rule] of Object.entries(tax.paths ?? {})) {
      const m = /^([a-z0-9-]+):(.+)$/.exec(key);
      if (!m || m[1] !== "workspace" || m[2]!.includes("..") || m[2]!.startsWith("/")) {
        invalid.push({ path: "taxonomy/tags.yaml", message: `path rule '${key}' must be workspace:<folder/ or file>` });
        continue;
      }
      for (const [k, list] of Object.entries(rule.grants)) {
        for (const p of list ?? []) if (!PRINCIPAL.test(p) || (p.startsWith("member:") && !byHandle.has(p.slice(7)))) invalid.push({ path: "taxonomy/tags.yaml", message: `${key}: grant ${k}: invalid principal '${p}'` });
      }
      pathRules.push({ repo: m[1]!, path: m[2]!, ...(rule.grants.read ? { read: [...rule.grants.read] } : {}), ...(rule.grants.edit ? { edit: [...rule.grants.edit] } : {}) });
    }
    pathRules.sort((a, b) => a.path.length - b.path.length);
    const bad = (message: string) => invalid.push({ path: "taxonomy/tags.yaml", message });
    /** The groups a list declares, those with a mistake reported and left out. */
    const declared = <G extends { group: string; label?: string | undefined; values?: readonly string[] | undefined }>(where: string, list: readonly G[] | undefined): (TagGroupDecl & { from: G })[] => {
      const out: (TagGroupDecl & { from: G })[] = [];
      for (const [i, d] of (list ?? []).entries()) {
        const at = `${where}[${i}]: group '${d.group}'`;
        if (!/^[a-z0-9][a-z0-9-]*$/.test(d.group)) bad(`${at} must be lower-case letters, digits and dashes (the part before the colon in maturity:draft)`);
        else if (out.some((x) => x.group === d.group)) bad(`${at} is declared twice`);
        else if (new Set(d.values ?? []).size !== (d.values ?? []).length) bad(`${at} lists a value twice`);
        else if ((d.values ?? []).some((v) => !v)) bad(`${at} lists an empty value`);
        else out.push({ group: d.group, ...(d.label ? { label: d.label } : {}), ...(d.values ? { values: [...d.values] } : {}), from: d });
      }
      return out;
    };
    docTags.push(...declared("docs.tags", tax.docs?.tags).map(({ from: _, ...d }) => d));
    if (tax.contacts?.tags) {
      const groups: ContactGroup[] = declared("contacts.tags", tax.contacts.tags).map(({ from, ...d }) => ({ ...d, ...(from.labels ? { labels: { ...from.labels } } : {}) }));
      for (const g of groups) {
        // A person's tag is always a slug: a value or a label for anything else would never be used.
        for (const v of [...(g.values ?? []), ...Object.keys(g.labels ?? {})]) if (slug(v) !== v) bad(`contacts.tags: group '${g.group}': '${v}' is written as a tag is kept: '${slug(v)}'`);
        for (const [v, label] of Object.entries(g.labels ?? {})) if (!label.trim()) bad(`contacts.tags: group '${g.group}': the label of '${v}' is empty`);
      }
      // A person's own line reads their company and role, so both are always there.
      contacts.groups = [...DEFAULT_GROUPS.filter((g) => (g.group === COMPANY || g.group === ROLE) && !groups.some((x) => x.group === g.group)), ...groups];
    }
    contacts.ignore = [...(tax.contacts?.ignore ?? [])];
    if (contacts.ignore.length > 100) bad("contacts.ignore: at most 100 patterns");
    for (const p of contacts.ignore) if (p.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(p)) bad(`contacts.ignore: '${p}' is a pattern of whole addresses, like no-reply@* or *@mailer.example`);
    contacts.agents = [...(tax.contacts?.agents ?? [])];
    for (const [i, h] of contacts.agents.entries()) {
      if (members.get(byHandle.get(h) ?? "")?.kind !== "agent") bad(`contacts.agents: '${h}' is not an agent here: name agents by handle, without the @`);
      else if (contacts.agents.indexOf(h) !== i) bad(`contacts.agents: '${h}' is listed twice`);
    }
  }

  const remotes: Snapshot["remotes"] = [];
  if (files["repos.yaml"] !== undefined) {
    const r = attempt("repos.yaml", () => decode(ReposFile, readYaml(files, "repos.yaml", borrowed))) ?? {};
    for (const rm of r.remotes ?? []) {
      // ssh or https Git URLs only; never a local path or an option-looking argument.
      if (!/^(git@[\w.-]+:[\w./-]+|https:\/\/[\w.-]+\/[\w./-]+|ssh:\/\/[\w@.:-]+\/[\w./-]+|file:\/\/\/[\w./-]+)$/.test(rm.url)) invalid.push({ path: "repos.yaml", message: `remote ${rm.name}: '${rm.url}' is not an ssh, https or file:/// Git URL` });
      if (!/^[a-z0-9][a-z0-9-]*$/.test(rm.name)) invalid.push({ path: "repos.yaml", message: `remote name '${rm.name}': lower-case words` });
      // A workspace mirror carries every file and its history, restricted folders included: say so.
      if (rm.repo === "workspace" && rm.scope !== "full" && pathRules.some((r) => r.read)) invalid.push({ path: "repos.yaml", message: `remote ${rm.name}: the workspace has restricted folders (${pathRules.filter((r) => r.read).map((r) => r.path).join(", ")}); mirroring sends them too: add scope: full to confirm` });
      remotes.push({ ...rm });
    }
  }

  const leadTemplates = compileLeadTemplates(files, invalid, borrowed);
  // A project needs no template: without `policies/leads/default.md`, `default` is the built-in one.
  if (!leadTemplates.has("default")) leadTemplates.set("default", BUILTIN_LEAD);
  const databases = compileDatabases(files, byHandle, teams, secrets, invalid, o.fresh ? { prior: o.prior } : null, borrowed);
  const environments = compileEnvironments(files, invalid, o.fresh ? { prior: o.prior?.files ?? {} } : null, borrowed);
  const telemetry = compileTelemetry(files, { channels, byPath }, invalid, borrowed);
  const connectors = files["ops/connectors.yaml"] === undefined ? new Map<string, Connector>()
    : compileConnectors(attempt("ops/connectors.yaml", () => decode(ConnectorsFile, readYaml(files, "ops/connectors.yaml", borrowed))) ?? {}, secrets, invalid);

  const runners = files["ops/runners.yaml"] === undefined ? new Map<string, Runner>()
    : compileRunners(attempt("ops/runners.yaml", () => decode(RunnersFile, readYaml(files, "ops/runners.yaml", borrowed))) ?? {}, { members, byHandle, secrets, installation }, invalid);

  const email = compileEmail(files, channels, byPath, secrets, invalid, attempt, o.fresh ? { prior: o.prior } : null, borrowed);

  const snap: Snapshot = {
    rev, files, channels, byPath, members, byHandle, reports, teams, hidden, secrets, sso, pathRules, docTags, contacts, remotes, leadTemplates, databases, environments, telemetry, connectors, runners, email,
    installation: {
      name: installation.name ?? "Mue", ...(installation.default_owner ? { default_owner: installation.default_owner } : {}),
      ...(installation.resolver ? { resolver: installation.resolver } : {}), ...(installation.leads ? { leads: installation.leads } : {}),
      ...(installation.own_agents ? { own_agents: installation.own_agents } : {}),
    },
    skill: Object.fromEntries(Object.entries(files).filter(([p]) => p.startsWith("skills/mue/"))),
  };

  // Cross-reference validation. Experiments first: they rewrite out labels before successors are checked.
  compileExperiments(snap, invalid);
  for (const ch of channels.values()) {
    validateChannel(snap, ch, invalid);
    for (const n of [...ch.secretNames, ...(ch.process.secrets ?? [])]) if (!secrets.has(n)) invalid.push({ path: ch.file, message: `unknown secret '${n}'` });
      else if (secrets.get(n)!.delivery === "server") invalid.push({ path: ch.file, message: `secret '${n}' is Mue's own (delivery: server): no channel names it` });
    for (const n of ch.process.secrets ?? []) if (!ch.secretNames.includes(n)) invalid.push({ path: ch.file, message: `process.secrets '${n}' must also be in access.secrets` });
    const env = o.fresh ? stepEnvironment(ch.run) : undefined;
    // A channel that named it before, when it was not defined either, is no change's mistake.
    const before = o.prior && !o.prior.environments.has(env ?? "") ? stepEnvironment(o.prior.channels.get(ch.id)?.run) : undefined;
    if (env !== undefined && !environments.has(env) && env !== before) invalid.push({ path: ch.file, message: `process.run.environment '${env}' is not defined: it needs environments/${env}/ with its environment.yaml and build.sh` });
    if (ch.run && prepareScript(files, ch.run) !== undefined) ch.run = { ...ch.run, prepares: true };
    const was = o.prior?.channels.get(ch.id)?.run;
    if (o.fresh && lacksWorktree(ch.run) && !(lacksWorktree(was) && stepEnvironment(was) === env)) {
      invalid.push({ path: ch.file, message: `environment '${env}' has a prepare.sh, which runs only in a worktree of the step's own: set process.run.worktree: true` });
    }
  }
  if (installation.default_owner && !byHandle.has(installation.default_owner)) {
    invalid.push({ path: "ops/installation.yaml", message: `unknown default_owner '${installation.default_owner}'` });
  }
  const resolverId = installation.resolver ? resolveChannelRef(snap, "", installation.resolver) : null;
  if (installation.resolver && !resolverId) {
    invalid.push({ path: "ops/installation.yaml", message: `unknown resolver channel '${installation.resolver}'` });
  } else if (resolverId && channels.get(resolverId)!.process.experiment) {
    invalid.push({ path: "ops/installation.yaml", message: `resolver '${installation.resolver}' is an experiment router: name an ordinary channel` });
  }
  const leadsId = installation.leads ? resolveChannelRef(snap, "", installation.leads) : null;
  if (installation.leads && !leadsId) {
    invalid.push({ path: "ops/installation.yaml", message: `unknown leads channel '${installation.leads}'` });
  } else if (leadsId && channels.get(leadsId)!.process.experiment) {
    invalid.push({ path: "ops/installation.yaml", message: `leads '${installation.leads}' is an experiment router: name an ordinary channel` });
  }
  for (const k of installation.own_agents?.kinds ?? []) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(k)) invalid.push({ path: "ops/installation.yaml", message: `own_agents.kinds: '${k}' is not a project's short name` });
  }
  if (installation.own_agents?.policy === "cloud" && !installation.own_agents.hosted) invalid.push({ path: "ops/installation.yaml", message: "own_agents.policy: 'cloud' needs a cloud runner: name it, and what each person may spend, in own_agents.hosted" });
  const hosted = installation.own_agents?.hosted;
  if (hosted) {
    const bad = (message: string) => invalid.push({ path: "ops/installation.yaml", message: `own_agents.hosted: ${message}` });
    const { max, warn_at } = hosted.budget;
    if (!runners.has(hosted.runner)) bad(`no runner '${hosted.runner}' in ops/runners.yaml`);
    if (max !== "unlimited" && !wholeAmount(max)) bad("budget.max is a whole number above 0, or unlimited");
    if (warn_at !== undefined && !(max !== "unlimited" && wholeAmount(warn_at) && warn_at < max)) bad("budget.warn_at is a whole number above 0 and below max, so it needs a max that is a number");
  }
  if ((installation.own_agents?.setup_guidance?.length ?? 0) > MAX_GUIDANCE) invalid.push({ path: "ops/installation.yaml", message: `own_agents.setup_guidance is at most ${MAX_GUIDANCE} characters` });
  if (invalid.length) throw new ConfigError(invalid);
  return snap;
}

/**
 * Lead templates (ADR 0009): every `policies/leads/<name>.md`. Front matter names it (`title`, a one-line
 * `description`, optional `model` and `effort`, or a whole `run`); the body, which must not be empty, is the lead's standing prompt.
 */
function compileLeadTemplates(files: Files, invalid: { path: string; message: string }[], borrowed: Borrowed | undefined): Map<string, LeadTemplate> {
  const out = new Map<string, LeadTemplate>();
  for (const path of Object.keys(files).sort()) {
    if (!path.startsWith("policies/leads/")) continue;
    const m = /^policies\/leads\/([a-z0-9][a-z0-9-]*)\.md$/.exec(path);
    if (!m) {
      invalid.push({ path, message: "a lead template is policies/leads/<name>.md, the name in lower-case letters, digits and dashes" });
      continue;
    }
    const fm = /^---\n([\s\S]*?)\n---\n?/.exec(files[path]!);
    if (!fm) {
      invalid.push({ path, message: "a lead template starts with front matter (---) naming its title and description" });
      continue;
    }
    let meta: typeof LeadTemplateMeta.Type;
    try {
      meta = decode(LeadTemplateMeta, parseYaml(fm[1]!, borrowed) ?? {});
    } catch (e) {
      invalid.push({ path, message: e instanceof Error ? e.message.replace(/^SchemaError\(|\)$/g, "") : String(e) });
      continue;
    }
    let run: LeadRun | undefined;
    if (meta.run) {
      try {
        run = readLeadRun(meta.run, "run");
      } catch (e) {
        invalid.push({ path, message: (e as Error).message });
      }
      if (meta.model || meta.effort) invalid.push({ path, message: "run names the model and effort: leave model and effort out beside it" });
    }
    const body = files[path]!.slice(fm[0].length).trim();
    if (!meta.title.trim()) invalid.push({ path, message: "title must not be empty" });
    if (!meta.description.trim() || meta.description.trim().includes("\n")) invalid.push({ path, message: "description is one line" });
    if (!body) invalid.push({ path, message: "the body (the lead's standing prompt) must not be empty" });
    out.set(m[1]!, { name: m[1]!, title: meta.title.trim(), description: meta.description.trim(), body, ...(meta.model ? { model: meta.model } : {}), ...(meta.effort ? { effort: meta.effort } : {}), ...(run ? { run } : {}) });
  }
  return out;
}

/**
 * Everyone below each manager: walk up from every member through its `manager:` line and the
 * managers of its teams (ADR 0005); a team manager is not above itself. A cycle is an error: on the
 * member when it is made only of `manager:` lines, else on people/teams.yaml, naming the path.
 */
function orgReports(members: Map<string, Member>, byHandle: Map<string, string>, teams: Map<string, Team>, invalid: { path: string; message: string }[]): Map<string, string[]> {
  type Step = { from: string; to: string; team?: string };
  // Each person above, and the team that puts them there (none: the member's own `manager:` line).
  const ups = (m: Member): Step[] => {
    const via = new Map<string, string | undefined>();
    const add = (h: string | undefined, team?: string) => {
      const id = h ? byHandle.get(h) : undefined;
      if (id && !via.has(id)) via.set(id, team);
    };
    add(m.manager);
    for (const t of m.teams ?? []) add(teams.get(t)?.manager, t);
    return [...via].map(([to, team]) => ({ from: m.id, to, ...(team !== undefined ? { team } : {}) }));
  };
  const handle = (id: string) => `@${members.get(id)?.handle ?? id}`;
  const teamName = (t: string) => t || '""';
  const teamCycles = new Set<string>();
  const reports = new Map<string, string[]>();
  for (const m of members.values()) {
    // A member's own team manager line is not an edge; its own `manager:` line is (that one is a cycle).
    const reached = new Map<string, Step>();
    const todo = ups(m).filter((s) => s.to !== m.id || s.team === undefined);
    while (todo.length) {
      const step = todo.shift()!;
      const up = step.to;
      if (reached.has(up)) continue;
      if (up === m.id) {
        const cycle = [step];
        while (cycle[0]!.from !== m.id) cycle.unshift(reached.get(cycle[0]!.from)!);
        const via = [...new Set(cycle.flatMap((s) => (s.team !== undefined ? [teamName(s.team)] : [])))];
        if (!via.length) {
          invalid.push({ path: `people/members/${m.handle}.yaml`, message: `manager cycle: @${m.handle} is above itself` });
          break;
        }
        const key = cycle.map((s) => `${s.from}>${s.to}:${JSON.stringify(s.team ?? null)}`).sort().join(" ");
        if (!teamCycles.has(key)) {
          teamCycles.add(key);
          const path = cycle.map((s) => (s.team !== undefined ? `team ${teamName(s.team)} (${handle(s.to)})` : `manager ${handle(s.to)}`)).join(" → ");
          invalid.push({ path: "people/teams.yaml", message: `manager cycle: @${m.handle} → ${path}; change the manager of team ${via.join(" or ")}` });
        }
        break;
      }
      reached.set(up, step);
      reports.set(up, [...(reports.get(up) ?? []), m.id]);
      const above = members.get(up);
      if (above) todo.push(...ups(above).filter((s) => s.to !== up));
    }
  }
  return reports;
}

/** The bases read so far in one compile, resolved, or why one is refused. Shared by every file that extends one: never written to. */
type Bases = Map<string, { base: unknown; size: number; chain: number } | { refused: unknown }>;
/** The most bases extending one another below a new file: each is a recursion, and an older server copies the whole chain at each. */
const MAX_CHAIN = 10;

/** `raw` with what it extends, and how many bases that is in a row. `seen`: `file` and those that led to it. */
function resolveExtends(files: Files, file: string, raw: unknown, seen: Set<string>, bases: Bases, borrowed: Borrowed | undefined): { value: unknown; chain: number } {
  if (!isPlainObject(raw) || typeof raw["extends"] !== "string") return { value: raw, chain: 0 };
  const basePath = joinPath(dirname(file), raw["extends"]);
  if (seen.has(basePath)) throw new Error(`extends cycle through ${basePath}`);
  if (!/\/_[^/]+\.yaml$/.test(basePath)) throw new Error(`extends must name a _*.yaml base (got ${basePath})`);
  let read = bases.get(basePath);
  // Those above, and this one with those below it when they are known: the same limit whichever file is read first.
  const chain = seen.size - 1 + (read && "chain" in read ? read.chain : 1);
  if (borrowed && chain > MAX_CHAIN) throw new Error(`more than ${MAX_CHAIN} bases extend one another`);
  if (!read) {
    try {
      seen.add(basePath);
      const { value: base, chain: below } = resolveBase(files, basePath, seen, bases, borrowed);
      seen.delete(basePath);
      read = { base, size: borrowed ? sizeOf(base) : 0, chain: below + 1 };
    } catch (refused) {
      read = { refused };
    }
    bases.set(basePath, read);
  }
  if ("refused" in read) throw read.refused;
  if (borrowed) borrow(borrowed, read.size);
  const { base } = read;
  const { extends: _drop, ...rest } = raw;
  void _drop;
  const merged = deepMerge(isPlainObject(base) ? { ...base, extends: undefined } : {}, rest);
  if (isPlainObject(merged)) delete merged["extends"];
  return { value: merged, chain: read.chain };
}

function resolveBase(files: Files, basePath: string, seen: Set<string>, bases: Bases, borrowed: Borrowed | undefined): { value: unknown; chain: number } {
  const baseRaw = readYaml(files, basePath, borrowed);
  decode(BaseFile, baseRaw);
  // Asset paths resolve relative to the declaring file: make the base's absolute.
  const proc = isPlainObject(baseRaw) && isPlainObject(baseRaw["process"]) ? baseRaw["process"] : null;
  if (proc) {
    const abs = (p: unknown) => (typeof p === "string" && !p.startsWith("/") ? `/${joinPath(dirname(basePath), p)}` : p);
    for (const k of ["prompt", "script"]) if (k in proc) proc[k] = abs(proc[k]);
    if (Array.isArray(proc["policy"])) proc["policy"] = proc["policy"].map(abs);
  }
  return resolveExtends(files, basePath, baseRaw, seen, bases, borrowed);
}

function inheritOps(parent: Channel | undefined, own: OpsSpec): Channel["ops"] {
  const inherited = parent
    ? { priority: parent.ops.priority, dispatch: parent.ops.dispatch, paused: parent.ops.paused, on_lost: parent.ops.on_lost, lost_after: parent.ops.lost_after, order: parent.ops.order, ...(parent.ops.agents ? { agents: parent.ops.agents } : {}), ...(parent.ops.remind_after ? { remind_after: parent.ops.remind_after } : {}), ...(parent.ops.run_override ? { run_override: parent.ops.run_override } : {}) }
    : DEFAULT_OPS;
  return { ...inherited, ...own } as Channel["ops"];
}

/** A secret's name in secrets.yaml, the variable a run receives it as, and that variable when `var` names none. */
export const SECRET_NAME = /^[a-z0-9][a-z0-9-]*$/;
export const SECRET_VAR = /^[A-Z_][A-Z0-9_]*$/;
export const secretVar = (name: string): string => name.toUpperCase().replace(/-/g, "_");

/** The ordinary principals of every grant. A channel's `claim` grant alone also takes PROJECT_LEAD (validateChannel). */
const PRINCIPAL = /^(all|member:[a-z0-9-]+|team:[a-z0-9-]+|kind:(human|agent)|role:(owner|admin|member))$/;
/**
 * The principal for a thread's project lead (ADR 0009): in a channel's `claim` grant, the lead of a thread's only
 * project may settle it there (`leadsThread`). It names no member, so it never matches one, and never feeds an offer.
 */
export const PROJECT_LEAD = "project:lead";

/** A channel or handle glob: `*` within one segment, `**` across them (one matcher with the swarm's targets). */
export { globMatch } from "./glob.ts";

/** A project is `projects/<slug>/` in the workspace repo; the compiler checks the shape only (ADR 0009). */
export const PROJECT_SLUG = /^[a-z0-9][a-z0-9-]*$/;

/**
 * `ops/connectors.yaml` (ADR 0016). Each app binds to exactly one lead, a kind or a standing project with its home
 * channel, and has its own secret; one app per lead in a connector. A watched channel starts instances on new threads
 * by default only when one kind app watches it: two would both start one.
 */
function compileConnectors(defs: typeof ConnectorsFile.Type, secrets: Snapshot["secrets"], invalid: { path: string; message: string }[]): Map<string, Connector> {
  const at = "ops/connectors.yaml";
  const err = (message: string) => invalid.push({ path: at, message });
  const out = new Map<string, Connector>();
  const name = /^[a-z0-9]+(-[a-z0-9]+)*$/;
  for (const [cn, def] of Object.entries(defs)) {
    if (!name.test(cn) || cn.length > 35) err(`connector name '${cn}': lower-case words joined by single dashes, at most 35 characters`);
    const watchers = new Map<string, number>();
    for (const a of Object.values(def.apps)) for (const ch of Object.keys(a.watched_channels ?? {})) watchers.set(ch, (watchers.get(ch) ?? 0) + 1);
    const apps = new Map<string, ConnectorApp>();
    for (const [an, a] of Object.entries(def.apps)) {
      const where = `${cn}.${an}`;
      if (!name.test(an) || an.length > 35) err(`${where}: app name: lower-case words joined by single dashes, at most 35 characters`);
      if (!secrets.has(a.secret)) err(`${where}: unknown secret '${a.secret}' (define it in secrets.yaml)`);
      if ([...apps.values()].some((x) => x.secret === a.secret)) err(`${where}: secret '${a.secret}' is another app's: each app has its own`);
      const target = a.kind ?? a.project;
      if (!a.kind === !a.project) err(`${where}: bind it to exactly one lead: kind: <slug> or project: <slug>`);
      else if (!PROJECT_SLUG.test(target!)) err(`${where}: '${target}' is not a project slug`);
      else if ([...apps.values()].some((x) => (x.kind ?? x.project) === target)) err(`${where}: '${target}' is another app's: one app per lead`);
      if (a.kind && (a.home_channel !== undefined || a.reaction_emoji !== undefined)) err(`${where}: home_channel and reaction_emoji are a standing project's (project:), not a kind's`);
      if (a.project && a.watched_channels) err(`${where}: watched_channels are a kind's: a standing project listens in its home_channel`);
      if (a.project && a.dm !== undefined) err(`${where}: dm is a kind's: each person's direct messages go to their own instance`);
      if (a.project && !a.home_channel?.trim()) err(`${where}: a standing project names its home_channel (the outside channel's ID)`);
      if (a.reaction_emoji !== undefined && !/^[a-z0-9_+-]{1,64}$/.test(a.reaction_emoji)) err(`${where}: reaction_emoji is an emoji name such as eyes`);
      if (a.kind) {
        const nt = Object.fromEntries(Object.entries(a.watched_channels ?? {}).map(([ch, w]) => [ch, w.new_threads ?? watchers.get(ch) === 1]));
        apps.set(an, { name: an, secret: a.secret, kind: a.kind, new_threads: nt, dm: a.dm ?? false });
      } else if (a.project) {
        apps.set(an, { name: an, secret: a.secret, project: a.project, home_channel: a.home_channel?.trim() ?? "", reaction_emoji: a.reaction_emoji ?? "eyes" });
      }
    }
    if (def.config_token !== undefined && !secrets.has(def.config_token)) err(`${cn}: config_token: unknown secret '${def.config_token}' (define it in secrets.yaml)`);
    if (def.config_token !== undefined && [...apps.values()].some((x) => x.secret === def.config_token)) err(`${cn}: config_token: secret '${def.config_token}' is an app's: give it its own`);
    out.set(cn, { name: cn, ...(def.config_token ? { config_token: def.config_token } : {}), apps });
  }
  return out;
}

/**
 * `ops/runners.yaml` (ADR 0028). A runner is an adapter this server drives itself, with one secret. An agent has at most
 * one, and is an ordinary agent: a worker class never leads, and people's own (ADR 0027) all go to the runner that
 * `own_agents.hosted` names, which is for them alone. Which of them do run there is on their own record (`stillHosted`).
 */
function compileRunners(defs: typeof RunnersFile.Type, at: Pick<Snapshot, "members" | "byHandle" | "secrets"> & { installation: typeof InstallationFile.Type }, invalid: { path: string; message: string }[]): Map<string, Runner> {
  const out = new Map<string, Runner>();
  const own = at.installation.own_agents;
  const err = (message: string) => invalid.push({ path: "ops/runners.yaml", message });
  const taken = new Map<string, string>();
  for (const [name, d] of Object.entries(defs)) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name.length > 35) err(`runner name '${name}': lower-case words joined by single dashes, at most 35 characters`);
    if (!SERVER_ADAPTERS.includes(d.adapter)) err(`${name}: adapter ${d.adapter} is not one this server runs itself (${SERVER_ADAPTERS.join(", ")})`);
    if (!at.secrets.has(d.secret)) err(`${name}: unknown secret '${d.secret}' (define it in secrets.yaml)`);
    if (d.base_url !== undefined && !/^https?:\/\/[^\s?#]+$/.test(d.base_url)) err(`${name}: base_url '${d.base_url}' is not an http(s) address`);
    const agents: string[] = [];
    for (const h of d.agents) {
      const id = at.byHandle.get(h.replace(/^@/, ""));
      const m = id ? at.members.get(id) : undefined;
      if (m?.kind !== "agent") err(`${name}: agents: '${h}' is not an agent here`);
      else if (m.fleet) err(`${name}: agents: @${m.handle} is a worker class (fleet:), which never leads`);
      else if (m.own_agent_of !== undefined) err(`${name}: agents: @${m.handle} is @${m.own_agent_of}'s own agent: those run on the runner own_agents.hosted names (ops/installation.yaml), which lists none`);
      else if (taken.has(m.id)) err(`${name}: agents: @${m.handle} is listed twice (${taken.get(m.id)}): one runner runs an agent's leads`);
      else {
        taken.set(m.id, name);
        agents.push(m.id);
      }
    }
    const devin = d.adapter === "devin";
    if (own?.hosted?.runner === name) {
      if (devin) err(`${name}: adapter devin does not run people's own agents: name another runner in own_agents.hosted`);
      if (d.agents.length) err(`${name}: agents: own_agents.hosted names this runner, so it is for people's own agents alone: leave agents empty, and give other leads a runner, and an account at the vendor, of their own`);
      if (d.work) err(`${name}: work: own_agents.hosted names this runner, so it is for people's own agents alone, which take no channel work there: leave work out`);
      if (d.max_budget === undefined) err(`${name}: max_budget: say what people's own agents may spend together in a month, or unlimited`);
      if ((own.policy ?? "local_only") !== "local_only") agents.push(...ownAgentIds(at));
    }
    if (!d.runs.length) err(`${name}: runs: name at least one model`);
    for (const r of d.runs) if (r.model === "any" || !r.model.trim() || /\s/.test(r.model)) err(`${name}: runs: name one model; '${r.model}' is not one`);
    for (const r of d.runs) {
      if (!devin) {
        if (r.modes) err(`${name}: runs: modes are Devin's alone`);
        continue;
      }
      if (r.model !== DEVIN_MODEL || r.efforts || d.runs.length > 1) err(`${name}: runs: Devin has no models and no efforts: write one run, { model: ${DEVIN_MODEL}, modes: [fusion] }`);
      const bad = r.modes?.filter((m) => !(DEVIN_MODES as readonly string[]).includes(m)) ?? [];
      if (bad.length || r.modes?.length === 0) err(`${name}: runs: modes: name at least one of ${DEVIN_MODES.join(", ")}${bad.length ? `, not ${bad.join(", ")}` : ""}`);
    }
    // Devin takes no access level: a lower one here would be a promise that nobody keeps.
    if (devin && d.runtime_mode !== "full-access") err(`${name}: runtime_mode: Devin gives every session full access, so write full-access`);
    if (!d.workspaces.length || d.workspaces.includes("any")) err(`${name}: workspaces: name each one; 'any' is not a workspace`);
    const environments = d.environments ?? {}, envs = Object.keys(environments);
    if (!envs.length) {
      if (!devin || d.environment !== undefined) err(`${name}: environments: name at least one, with the vendor's ID for it`);
    } else if (d.environment === undefined && envs.length > 1) err(`${name}: environment: say which of ${envs.join(", ")} a computer is made from when a channel names none`);
    else if (d.environment !== undefined && !envs.includes(d.environment)) err(`${name}: environment '${d.environment}' is not one of its environments (${envs.join(", ")})`);
    if (!(RUNTIME_MODES as readonly string[]).includes(d.runtime_mode)) err(`${name}: runtime_mode is one of ${RUNTIME_MODES.join(", ")}`);
    const capacity = d.capacity ?? 4;
    if (capacity !== "unlimited" && !wholeAmount(capacity)) err(`${name}: capacity is a whole number above 0, or unlimited`);
    if (d.max_budget !== undefined && d.max_budget !== "unlimited" && !wholeAmount(d.max_budget)) err(`${name}: max_budget is a whole number above 0, or unlimited`);
    const amount = (v: number | "unlimited", at: string): number | null => {
      if (v !== "unlimited" && !wholeAmount(v)) err(`${name}: ${at} is a whole number above 0, or unlimited`);
      return v === "unlimited" ? null : v;
    };
    out.set(name, {
      name, adapter: d.adapter, secret: d.secret, base_url: d.base_url?.replace(/\/+$/, "") ?? null, agents, runs: d.runs.map((r) => ({ model: r.model, efforts: [...(r.efforts?.length ? r.efforts : ["default"])], ...(devin ? { modes: [...(r.modes ?? ["fusion"])] } : {}) })),
      workspaces: [...d.workspaces], environment: environments[d.environment ?? envs[0] ?? ""] ?? "", environments: { ...environments }, runtime_mode: d.runtime_mode, capacity: capacity === "unlimited" ? null : capacity, max_budget: d.max_budget === "unlimited" ? null : d.max_budget ?? null,
      work: d.work ? { capacity: amount(d.work.capacity ?? 1, "work.capacity"), max: amount(d.work.budget.max, "work.budget.max") } : null,
    });
  }
  return out;
}

/**
 * `ops/email.yaml` and its routing table (ADR 0019, 0021): `ops/email/<domain>.yaml`, one per domain (only the setup's
 * own domain until a second has its SES identity and MX). A revision with no table reads its channels' legacy
 * `ops.email` keys as exact routes, so threads pinned to a revision from before routing keep working. New configuration
 * (`fresh`) may keep a channel's binding as `prior` has it, until an admin merges the move, but never add or change one;
 * and no revision may hold both shapes, so no address is bound in two places.
 */
function compileEmail(files: Files, channels: Map<string, Channel>, byPath: Map<string, string>, secrets: Snapshot["secrets"], invalid: { path: string; message: string }[], attempt: <T>(path: string, fn: () => T) => T | undefined, fresh: { prior: Snapshot | undefined } | null, borrowed: Borrowed | undefined): EmailSetup | null {
  const at = "ops/email.yaml";
  const def = files[at] === undefined ? undefined : attempt(at, () => decode(EmailFile, readYaml(files, at, borrowed)));
  const err = (message: string) => invalid.push({ path: at, message });
  let setup: Omit<EmailSetup, "routes"> | null = null;
  if (def) {
    const region = def.region ?? "ca-central-1";
    const sub = def.inbound_subdomain ?? "in";
    const prefix = def.prefix ?? "email-in/";
    const domain = def.domain.toLowerCase();
    if (!DOMAIN_NAME.test(domain)) err(`domain '${def.domain}' is not a domain name`);
    // An empty inbound_subdomain puts channel addresses on the domain itself (its MX), for a domain with no mail of its own.
    if (sub !== "" && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(sub)) err(`inbound_subdomain '${sub}' is one DNS label, or empty for the domain itself`);
    if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) err(`region '${region}' is not an AWS region`);
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(def.bucket)) err(`bucket '${def.bucket}' is not an S3 bucket name`);
    if (!/^(?:[\w-]+\/)+$/.test(prefix)) err(`prefix '${prefix}' is folders ending in /, such as email-in/`);
    for (const k of ["inbound_topic", "events_topic"] as const) {
      if (!new RegExp(`^arn:aws:sns:${region}:\\d{12}:[\\w-]{1,256}$`).test(def[k])) err(`${k} is an SNS topic ARN in ${region}`);
    }
    if (def.inbound_topic === def.events_topic) err("inbound_topic and events_topic are two topics");
    if (!/^[\w-]{1,64}$/.test(def.configuration_set)) err(`configuration_set '${def.configuration_set}' is a configuration set name`);
    if (def.secret !== undefined && !secrets.has(def.secret)) err(`unknown secret '${def.secret}' (define it in secrets.yaml)`);
    const l = def.limits ?? {};
    const whole = (k: string, v: number | undefined, max = Infinity) => {
      if (v !== undefined && (!Number.isSafeInteger(v) || v < 1 || v > max)) err(`limits.${k} is a whole number from 1 to ${max === Infinity ? "any" : max}`);
    };
    whole("per_address_minute", l.per_address_minute);
    whole("per_sender_hour", l.per_sender_hour);
    whole("max_bytes", l.max_bytes, EMAIL_MAX_BYTES);
    setup = {
      domain, inbound: sub ? `${sub}.${domain}` : domain, region, bucket: def.bucket, prefix, inbound_topic: def.inbound_topic, events_topic: def.events_topic,
      configuration_set: def.configuration_set, secret: def.secret ?? null,
      limits: { per_address_minute: l.per_address_minute ?? 60, per_sender_hour: l.per_sender_hour ?? 30, max_bytes: l.max_bytes ?? EMAIL_MAX_BYTES },
    };
  }
  const tableFile = emailRoutesFile(setup?.domain ?? "<domain>");
  // On the domain itself, the addresses a certificate authority may mail to prove control are never routed.
  const reserved = new Set(setup && setup.inbound === setup.domain ? DCV_LOCALS : []);
  const pathOf = (id: string) => channels.get(id)?.path ?? id;
  // A route's landing: its channel (a path, `#` optional), display name and senders, checked as P1 checked ops.email.
  const landing = (file: string, where: string, d: { channel: string; display_name?: string | undefined; senders?: "anyone" | readonly string[] | undefined }, perr: (m: string) => void): Omit<EmailRoute, "kind" | "match"> | null => {
    if (d.display_name !== undefined && (d.display_name.length > 100 || /[\u0000-\u001f\u007f"<>]/.test(d.display_name))) perr(`${where}: display_name is at most 100 characters, with no quotes, angle brackets or control characters`);
    if (Array.isArray(d.senders)) for (const s of d.senders) if (!DOMAIN_NAME.test(s)) perr(`${where}: senders: '${s}' is not a domain name`);
    const id = resolveChannelRef({ channels, byPath }, "", d.channel.replace(/^#/, ""));
    const ch = id ? channels.get(id) : undefined;
    if (!ch) {
      perr(`${where}: unknown channel '${d.channel}'`);
      return null;
    }
    if (ch.process.experiment) perr(`${where}: #${ch.path} is an experiment router: it holds no threads, so it takes no mail`);
    return { channel: ch.id, display_name: d.display_name ?? null, senders: d.senders === undefined || d.senders === "anyone" ? "anyone" : [...d.senders], file, at: where };
  };

  const tableFiles = Object.keys(files).filter((p) => p.startsWith("ops/email/")).sort();
  const legacy = [...channels.values()].filter((ch) => ch.ops.email);
  // A binding new configuration keeps exactly as the revision it replaces has it (unrelated changes before the move).
  const kept = (ch: Channel) => !!fresh?.prior && canonical(fresh.prior.channels.get(ch.id)?.ops.email ?? null) === canonical(ch.ops.email);
  for (const ch of legacy) {
    // One shape per revision, and new configuration adds no binding outside the table: an address is never bound in two places.
    if (tableFiles.length || (fresh && !kept(ch))) {
      invalid.push({ path: ch.file, message: `ops.email moved to ${tableFile} (ADR 0021): an installation admin moves every channel's address there with mue email move-routes` });
    }
  }
  for (const p of tableFiles) {
    if (!setup) invalid.push({ path: p, message: `a routing table needs the installation's ${at}` });
    else if (p !== tableFile) invalid.push({ path: p, message: `routes for ${setup.inbound} live in ${tableFile}; another domain needs its own SES identity and MX, which Mue does not set up yet` });
  }
  if (!setup) {
    if (files[at] === undefined) for (const ch of legacy) invalid.push({ path: ch.file, message: "ops.email needs the installation's ops/email.yaml" });
    return null;
  }

  if (files[tableFile] === undefined) {
    // A revision from before routing: each channel's ops.email is an exact route (ADR 0019's one address per channel).
    const routes: EmailRoute[] = [];
    for (const ch of legacy) {
      const e = ch.ops.email!;
      const cerr = (message: string) => invalid.push({ path: ch.file, message });
      if (!EMAIL_LOCAL.test(e.address)) cerr(`ops.email.address '${e.address}' is a local part: lower-case letters, digits, '.', '_' and '-' (no '+', which carries reply tokens)`);
      const l = landing(ch.file, "ops.email", { ...e, channel: ch.path }, (m) => cerr(m.replace(/^ops\.email: (display_name|senders)/, "ops.email.$1")));
      if (l) routes.push({ ...l, kind: "exact", match: e.address });
    }
    const { table, errors } = buildTable(tableFile, true, routes, null, pathOf, reserved);
    // A legacy duplicate names the second channel's file, as P1 did.
    for (const e of errors) invalid.push({ path: e.route.file, message: e.message });
    return { ...setup, routes: table };
  }

  const perr = (message: string) => invalid.push({ path: tableFile, message });
  const t = attempt(tableFile, () => decode(EmailRoutesFile, readYaml(files, tableFile, borrowed))) ?? {};
  const routes: EmailRoute[] = [];
  (t.routes ?? []).forEach((r, i) => {
    const where = `routes[${i}]`;
    if ((r.address === undefined) === (r.pattern === undefined)) return perr(`${where}: give one of address or pattern`);
    const l = landing(tableFile, where, r, perr);
    if (r.address !== undefined) {
      if (!EMAIL_LOCAL.test(r.address)) return perr(`${where}: address '${r.address}' is a local part: lower-case letters, digits, '.', '_' and '-' (no '+', which carries reply tokens)`);
      if (l) routes.push({ ...l, kind: "exact", match: r.address });
    } else {
      const s = splitPattern(r.pattern!);
      if (!s) return perr(`${where}: pattern '${r.pattern}' is a local part with one '*' (one or more of a-z, 0-9, '.', '_', '-'), such as dev* or *-alerts: no '+', which carries reply tokens; for everything, use catch_all`);
      if (!patternLive(s)) return perr(`${where}: pattern '${r.pattern}' matches no address Mue routes: a local part starts and ends with a letter or digit, has no '..', and is at most 64 characters`);
      if (l) routes.push({ ...l, kind: "pattern", match: r.pattern! });
    }
  });
  const ca = t.catch_all === undefined ? null : landing(tableFile, "catch_all", typeof t.catch_all === "string" ? { channel: t.catch_all } : t.catch_all, perr);
  const { table, errors } = buildTable(tableFile, false, routes, ca ? { ...ca, kind: "catch_all", match: "*" } : null, pathOf, reserved);
  for (const e of errors) perr(e.message);
  return { ...setup, routes: table };
}

function validateChannel(snap: Snapshot, ch: Channel, invalid: { path: string; message: string }[]): void {
  const err = (message: string) => invalid.push({ path: ch.file, message });
  for (const key of GRANT_KEYS) {
    for (const p of ch.grants[key]) {
      if (!PRINCIPAL.test(p) && p !== PROJECT_LEAD) err(`grant ${key}: invalid principal '${p}'`);
      else if (p === PROJECT_LEAD && key !== "claim") err(`grant ${key}: '${PROJECT_LEAD}' belongs in the claim grant only (a project's lead settles its threads there)`);
      else if (p.startsWith("member:") && !snap.byHandle.has(p.slice(7))) err(`grant ${key}: unknown member '${p.slice(7)}'`);
      else if (p.startsWith("team:") && !snap.teams.has(p.slice(5))) err(`grant ${key}: unknown team '${p.slice(5)}'`);
    }
  }
  const hard = ch.ops.hard_concurrency;
  if (hard !== undefined && (!Number.isSafeInteger(hard) || hard < 1)) err(`ops.hard_concurrency is a whole number of at least 1 (got ${hard})`);
  for (const d of ["lost_after", "remind_after"] as const) {
    const v = ch.ops[d];
    if (v) try { parseDuration(v); } catch (e) { err(`ops.${d}: ${(e as Error).message}`); }
  }
  const scheduleIds = new Set<string>();
  for (const s of ch.ops.schedules ?? []) {
    if (scheduleIds.has(s.id)) err(`schedule ${s.id}: duplicate id`);
    scheduleIds.add(s.id);
    try { for (const c of crons(s.cron)) parseCron(c); } catch (e) { err(`schedule ${s.id}: ${(e as Error).message}`); }
    try { new Intl.DateTimeFormat("en-CA", { timeZone: s.tz ?? "UTC" }); } catch { err(`schedule ${s.id}: unknown time zone '${s.tz}'`); }
    try {
      if (s.catch_up && parseDuration(s.catch_up) > 7 * 86_400_000) err(`schedule ${s.id}: catch_up is at most 7d`);
    } catch (e) { err(`schedule ${s.id}: ${(e as Error).message}`); }
    if (s.swarm) {
      const owner = snap.byHandle.get(s.swarm.owner);
      if (!owner) err(`schedule ${s.id}: swarm.owner: unknown member '${s.swarm.owner}'`);
      else if (snap.members.get(owner)?.kind !== "human") err(`schedule ${s.id}: swarm.owner must be a person (a person roots every swarm)`);
      if (!Number.isSafeInteger(s.swarm.limit) || s.swarm.limit < 1) err(`schedule ${s.id}: swarm.limit is a positive whole number of weighted tokens`);
      const m = s.swarm.max_running;
      if (m !== undefined && (!Number.isInteger(m) || m < 1 || m > 100)) err(`schedule ${s.id}: swarm.max_running is a whole number from 1 to 100`);
    }
    if (s.owner !== undefined) {
      // A lineage's owner is a person (ADR 0020): their agents run its steps. A suspended one is refused at the server.
      const owner = snap.byHandle.get(s.owner);
      if (!owner) err(`schedule ${s.id}: owner: unknown member '${s.owner}'`);
      else if (snap.members.get(owner)?.kind !== "human") err(`schedule ${s.id}: owner must be a person (whose agents run its threads), not the agent @${s.owner}`);
    }
  }
  if (ch.process.on_error) {
    const target = resolveChannelRef(snap, ch.path, ch.process.on_error.channel);
    if (!target) err(`on_error.channel '${ch.process.on_error.channel}' not found`);
    else if (snap.channels.get(target)?.process.script) err("on_error.channel must not be a script channel");
    else if (snap.channels.get(target)?.process.experiment) err(`on_error.channel '${ch.process.on_error.channel}' is an experiment router: name an ordinary channel`);
    else if (sensitiveRoot(snap, snap.channels.get(target)!) !== sensitiveRoot(snap, ch)) err("on_error.channel crosses a sensitive-tree boundary");
  }
  const exits = ch.process.exits ?? {};
  for (const [name, exit] of Object.entries(exits)) validateExit(snap, ch, name, exit, exits, err);
}

/** The router whose out label `<router>/out` a static successor names (ADR 0008), else null. The label is not a
 *  channel: it has no id and no `byPath` entry, so nothing but a static successor can name it. */
function outLabel(routerByPath: ReadonlyMap<string, string>, fromPath: string, ref: string): string | null {
  if (ref.startsWith("fields.") || ref.startsWith("ch_")) return null;
  let path: string;
  try {
    path = ref.startsWith("/") ? joinPath("", ref) : ref.startsWith(".") ? joinPath(fromPath, ref) : ref;
  } catch {
    return null;
  }
  return path.endsWith("/out") ? routerByPath.get(path.slice(0, -4)) ?? null : null;
}

/**
 * Resolve every `process.experiment` (ADR 0008) and rewrite out labels. A router only routes; its arms and
 * `out.to` are ordinary channels in its sensitive tree. Each arm's channel set is computed on the authored
 * graph over static same-lineage routes, and each arm must reach the out label that way (a `fields.*` route
 * cannot name it). A static successor naming `<router>/out` from a channel in one of that router's arms, one
 * at a time and in the same lineage, becomes a successor into `out.to` tagged `closes: <router id>`.
 */
function compileExperiments(snap: Snapshot, invalid: { path: string; message: string }[]): void {
  const routers = [...snap.channels.values()].filter((c) => c.process.experiment);
  if (!routers.length) return;
  const routerByPath = new Map(routers.map((r) => [r.path, r.id]));
  for (const ch of routers) {
    const spec = ch.process.experiment!;
    const err = (message: string) => invalid.push({ path: ch.file, message: `experiment: ${message}` });
    const p = ch.process;
    if (p.exits || p.run || p.script || p.prompt || p.policy || p.on_error) err("a router only routes: no exits, run, script, prompt, policy or on_error of its own");
    const outChild = snap.byPath.get(`${ch.path}/out`);
    if (outChild) invalid.push({ path: snap.channels.get(outChild)!.file, message: `${ch.path}/out is the out label of the experiment ${ch.path}: no channel may use that path` });
    if (spec.arms.length < 2) err("needs at least two arms");
    const root = sensitiveRoot(snap, ch);
    const target = (ref: string, what: string): string | null => {
      const id = resolveChannelRef(snap, ch.path, ref);
      const t = id ? snap.channels.get(id) : undefined;
      if (!t) return err(`${what} '${ref}' not found`), null;
      if (t.process.experiment) return err(`${what} '${ref}' is a router: name an ordinary channel`), null;
      if (sensitiveRoot(snap, t) !== root) return err(`${what} '${ref}' crosses a sensitive-tree boundary`), null;
      return t.id;
    };
    const arms: ExperimentArm[] = [];
    for (const a of spec.arms) {
      if (!/^[a-z0-9][a-z0-9_-]*$/.test(a.id)) err(`arm id '${a.id}': lower-case words`);
      if (spec.arms.filter((x) => x.id === a.id).length > 1) err(`duplicate arm '${a.id}'`);
      if (!(a.weight > 0) || !Number.isFinite(a.weight)) err(`arm ${a.id}: weight must be more than 0`);
      const id = target(a.channel, `arm ${a.id}: channel`);
      if (id) arms.push({ id: a.id, channelId: id, weight: a.weight, channels: [] });
    }
    const toId = target(spec.out.to, "out.to");
    const status = spec.status ?? "running";
    if (status === "concluded" && !spec.winner) err("a concluded experiment names its winner");
    if (spec.winner && !spec.arms.some((a) => a.id === spec.winner)) err(`winner '${spec.winner}' is not an arm`);
    if (spec.winner && status !== "concluded") err("winner is for status: concluded");
    if (toId && arms.length === spec.arms.length) ch.experiment = { salt: spec.salt ?? "", status, winner: spec.winner ?? null, arms, toId };
  }

  // Arm channel sets and reachability, on the authored graph (before any label is rewritten).
  const staticRoutes = (c: Channel) =>
    Object.values(c.process.exits ?? {}).flatMap((e) => (e.create ?? []).filter((s) => !s.channel.startsWith("fields.") && !s.new_lineage && !s.from_task));
  const armChannels = new Map<string, Set<string>>();
  for (const router of routers) {
    const exp = router.experiment;
    if (!exp) continue;
    const all = new Set<string>();
    for (const arm of exp.arms) {
      const seen = new Set([arm.channelId]);
      const todo = [arm.channelId];
      let reaches = false;
      while (todo.length) {
        const c = snap.channels.get(todo.pop()!)!;
        for (const s of staticRoutes(c)) {
          if (outLabel(routerByPath, c.path, s.channel) === router.id) {
            reaches = true;
            continue;
          }
          const n = resolveChannelRef(snap, c.path, s.channel);
          if (!n || n === exp.toId || seen.has(n) || snap.channels.get(n)!.process.experiment) continue;
          seen.add(n);
          todo.push(n);
        }
      }
      arm.channels = [...seen];
      for (const c of seen) all.add(c);
      if (!reaches) invalid.push({ path: router.file, message: `experiment: arm ${arm.id} (${snap.channels.get(arm.channelId)?.path}) never reaches ${router.path}/out over static routes: route its last exit there` });
    }
    armChannels.set(router.id, all);
  }

  // Rewrite each out label to out.to, tagged with the segment it closes.
  for (const c of snap.channels.values()) {
    const exits = c.process.exits;
    if (!exits) continue;
    let changed = false;
    const next: Record<string, ExitSpec> = {};
    for (const [name, e] of Object.entries(exits)) {
      next[name] = !e.create ? e : {
        ...e,
        create: e.create.map((s): CompiledSuccessor => {
          const r = outLabel(routerByPath, c.path, s.channel);
          const exp = r ? snap.channels.get(r)!.experiment : null;
          if (!r || !exp) return s;
          const router = snap.channels.get(r)!;
          const at = (m: string) => invalid.push({ path: c.file, message: `exit ${name}: ${m}` });
          if (!armChannels.get(r)!.has(c.id)) at(`'${s.channel}' is the out label of ${router.path}: only a channel in one of its arms may name it`);
          if (s.count === "0..n" || s.new_lineage || s.from_task) at(`'${s.channel}' closes a segment of ${router.path}: it is one successor in the same lineage (no count: 0..n, new_lineage or from_task)`);
          changed = true;
          return { ...s, channel: `/${snap.channels.get(exp.toId)!.path}`, closes: r };
        }),
      };
    }
    if (changed) c.process = { ...c.process, exits: next };
  }
}

function validateExit(snap: Snapshot, ch: Channel, name: string, exit: ExitSpec, exits: Record<string, ExitSpec>, err: (m: string) => void): void {
  const at = (m: string) => err(`exit ${name}: ${m}`);
  if (!/^[a-z][a-z0-9_-]*$/.test(name)) at("exit names are lower-case words");
  if (exit.kind === "wait" && !exit.ask && !exit.until) at("a wait exit needs ask or until");
  if (exit.kind !== "wait" && (exit.ask || exit.until)) at("ask/until are only for wait exits");
  if (exit.until?.duration) try { parseDuration(exit.until.duration); } catch (e) { at((e as Error).message); }
  if (exit.timeout_exit) {
    const t = exits[exit.timeout_exit];
    if (!exit.until?.duration) at("timeout_exit requires until.duration");
    if (!t || t.kind === "wait") at(`timeout_exit '${exit.timeout_exit}' must name a settle or fail exit`);
    else if (requiresInput(t)) at(`timeout_exit '${exit.timeout_exit}' must need no fields or bodies`);
  }
  if (exit.ask) validateAsk(snap, exit.ask, exits, at);
  if (exit.notify && exit.kind !== "settle") at("notify is for settle exits");
  for (const [f, spec] of Object.entries(exit.fields ?? {})) {
    if (spec.type === "enum" && !spec.values?.length) at(`field ${f}: enum needs values`);
  }
  for (const v of Object.values(exit.refs ?? {})) {
    if (v.startsWith("fields.") && !exit.fields?.[v.slice(7)]) at(`refs: unknown field '${v}'`);
  }
  const ids = new Set<string>();
  for (const [i, s] of (exit.create ?? []).entries()) {
    const sid = s.id ?? `#${i}`;
    if (ids.has(sid)) at(`create: duplicate id '${sid}'`);
    ids.add(sid);
    if (s.channel.startsWith("fields.")) {
      const f = exit.fields?.[s.channel.slice(7)];
      if (!f || f.type !== "channel") at(`create ${sid}: '${s.channel}' must be a channel field`);
    } else {
      const target = resolveChannelRef(snap, ch.path, s.channel);
      if (!target) at(`create ${sid}: channel '${s.channel}' not found`);
      else if (sensitiveRoot(snap, snap.channels.get(target)!) !== sensitiveRoot(snap, ch)) at(`create ${sid}: crosses a sensitive-tree boundary`);
      else if (s.start === "waiting" && s.ask?.default && s.ask.default !== "hold") {
        const texits = snap.channels.get(target)?.process.exits ?? {};
        if (!texits[s.ask.default.exit]) at(`create ${sid}: ask default exit '${s.ask.default.exit}' not in target channel`);
      }
    }
    for (const a of s.after ?? []) {
      const dep = (exit.create ?? []).find((o) => o.id === a);
      if (!dep) at(`create ${sid}: after '${a}' is not a sibling id`);
      else if (dep.from_task) at(`create ${sid}: cannot wait on '${a}', a from_task successor that may not be created`);
    }
    if (s.start === "waiting" && !s.ask) at(`create ${sid}: start: waiting requires ask`);
    if (s.on_none === "wait") at(`create ${sid}: on_none: wait is not available yet`);
    if (s.from_task && (s.after?.length || s.count === "0..n" || s.start === "waiting")) at(`create ${sid}: a from_task successor is a single new lineage without after or start`);
  }
  // Sibling dependencies must form a DAG, or the successors block each other forever.
  const after = new Map((exit.create ?? []).map((s, i) => [s.id ?? `#${i}`, s.after ?? []]));
  const state = new Map<string, 1 | 2>();
  const visit = (id: string): boolean => {
    if (state.get(id) === 2) return false;
    if (state.get(id) === 1) return true;
    state.set(id, 1);
    const cyclic = (after.get(id) ?? []).some(visit);
    state.set(id, 2);
    return cyclic;
  };
  if ([...after.keys()].some(visit)) at("create: successors depend on each other in a cycle");
}

function validateAsk(snap: Snapshot, ask: NonNullable<ExitSpec["ask"]>, exits: Record<string, ExitSpec>, at: (m: string) => void): void {
  if (ask.deadline) try { parseDuration(ask.deadline); } catch (e) { at(`ask.deadline: ${(e as Error).message}`); }
  if (ask.default && ask.default !== "hold") {
    const t = exits[ask.default.exit];
    if (!t) at(`ask default exit '${ask.default.exit}' not found`);
    else if (requiresInput(t)) at(`ask default exit '${ask.default.exit}' must need no fields or bodies`);
  }
  if (ask.to) {
    const ok = ["owner", "project_owner", "admins", "lead"].includes(ask.to)
      || (ask.to.startsWith("member:") && snap.byHandle.has(ask.to.slice(7)));
    if (!ok) at(`ask.to '${ask.to}' must be owner | project_owner | admins | lead | member:<handle>`);
  }
}

export function requiresInput(exit: ExitSpec): boolean {
  if (exit.summary?.required) return true;
  if (exit.reason?.required) return true;
  if (Object.values(exit.fields ?? {}).some((f) => f.required)) return true;
  return (exit.create ?? []).some((s) => s.body === "required" || s.count === "0..n" || s.channel.startsWith("fields."));
}

// ---- cron (5 fields, numbers, ranges, steps, lists) ------------------------------------------

export interface Cron { min: Set<number>; hour: Set<number>; dom: Set<number>; mon: Set<number>; dow: Set<number>; domStar: boolean; dowStar: boolean }

/** A schedule's cron field as a list. */
export function crons(cron: string | readonly string[]): readonly string[] {
  return typeof cron === "string" ? [cron] : cron;
}

export function parseCron(expr: string): Cron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron '${expr}' needs 5 fields`);
  const field = (s: string, lo: number, hi: number): Set<number> => {
    const out = new Set<number>();
    for (const item of s.split(",")) {
      const [range, stepS] = item.split("/");
      const step = stepS ? Number(stepS) : 1;
      let a = lo, b = hi;
      if (range !== "*") {
        const [x, y] = range!.split("-");
        a = Number(x);
        b = y !== undefined ? Number(y) : stepS ? hi : a;
      }
      if (![a, b, step].every(Number.isInteger) || a < lo || b > hi || a > b || step < 1) throw new Error(`cron field '${s}' out of range`);
      for (let v = a; v <= b; v += step) out.add(v === 7 && hi === 7 ? 0 : v);
    }
    return out;
  };
  return {
    min: field(parts[0]!, 0, 59), hour: field(parts[1]!, 0, 23), dom: field(parts[2]!, 1, 31),
    mon: field(parts[3]!, 1, 12), dow: field(parts[4]!, 0, 7), domStar: parts[2] === "*", dowStar: parts[4] === "*",
  };
}
