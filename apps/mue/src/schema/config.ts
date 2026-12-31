// Configuration file schemas. Unknown keys are errors.
import { Schema as S } from "effect";

const Str = S.String;
const StrList = S.Array(S.String);
const opt = S.optionalKey;

/** What starts a run (ADR 0023). */
export const AdapterKind = S.Literals(["t3code", "claude-code", "antigravity", "factory", "devin"]);
export type AdapterKind = typeof AdapterKind.Type;

export const RunSpec = S.Struct({
  /** Required in new configuration: only a revision from before ADR 0023 leaves it out, and reads as `t3code`. */
  adapter: opt(AdapterKind),
  workspace: Str,
  /** Required for `t3code` (a T3 provider); an adapter with a single provider leaves it out. */
  provider: opt(Str),
  model: Str,
  effort: opt(Str),
  /** Launch the step in its own git worktree and branch; off by default. */
  worktree: opt(S.Boolean),
  /** T3 access level for this step (`auto`, `full-access`, …); the host's own `runtime_mode` when absent. */
  runtime_mode: opt(Str),
  /** The adapter's own settings, decoded by its schema (src/domain/runs.ts). */
  options: opt(S.Record(Str, S.Unknown)),
  /**
   * What is installed on the machine. For a wrapper's adapter, an environment under `environments/` (ADR 0029): only a
   * wrapper that advertises it is offered the step. On a cloud runner (ADR 0028), what the computer is made from, by the
   * name `ops/runners.yaml` gives it; the runner's own `environment` when absent.
   */
  environment: opt(Str),
  /**
   * In what its runner's vendor counts (ADR 0028), what each lead of this channel may spend in a calendar month (UTC), and
   * each work claim here in all: it is told at `warn_at` and stopped at `max`. Whole numbers, so that a vendor with a limit of its own can be given one.
   */
  budget: opt(S.Struct({ max: S.Number, warn_at: opt(S.Number) })),
});

/**
 * A lead's whole run (ADR 0023): a project's `lead_run` or a lead template's `run`, over the lead channel's
 * `process.run`. What it leaves out (worktree, runtime_mode, options) stays the channel's, and so does `workspace` when
 * it names none.
 */
export const LeadRunSpec = S.Struct({ adapter: AdapterKind, workspace: opt(Str), provider: opt(Str), model: Str, effort: opt(Str) });
export type LeadRunSpec = typeof LeadRunSpec.Type;

export const FieldType = S.Literals([
  "string", "markdown", "url", "number", "enum", "member", "thread", "date", "channel",
]);

export const FieldSpec = S.Struct({
  type: FieldType,
  required: opt(S.Boolean),
  values: opt(StrList),
});

export const AskSpec = S.Struct({
  pattern: S.Literals(["question", "approval", "review"]),
  to: opt(Str),
  options: opt(S.Literals(["required", "optional"])),
  default: opt(S.Union([S.Literal("hold"), S.Struct({ exit: Str })])),
  deadline: opt(Str),
  urgency: opt(S.Literals(["low", "normal", "high"])),
  evidence: opt(S.Literals(["required", "optional"])),
});

export const SuccessorSpec = S.Struct({
  id: opt(Str),
  channel: Str,
  title: opt(Str),
  body: opt(Str),
  after: opt(StrList),
  after_mode: opt(S.Literals(["hard", "soft"])),
  new_lineage: opt(S.Boolean),
  from_task: opt(S.Literal("next")),
  count: opt(S.Literals(["1", "0..n"])),
  on_none: opt(S.Literals(["settle", "wait"])),
  refs: opt(S.Record(Str, Str)),
  start: opt(S.Literals(["ready", "waiting"])),
  ask: opt(AskSpec),
});

export const ExitSpec = S.Struct({
  kind: S.Literals(["settle", "wait", "fail"]),
  description: opt(Str),
  summary: opt(S.Struct({ required: opt(S.Boolean), max: opt(S.Number) })),
  fields: opt(S.Record(Str, FieldSpec)),
  refs: opt(S.Record(Str, Str)),
  notify: opt(S.Literal("fyi")),
  until: opt(S.Struct({ resume: opt(S.Boolean), duration: opt(Str) })),
  timeout_exit: opt(Str),
  ask: opt(AskSpec),
  reason: opt(S.Struct({ required: opt(S.Boolean) })),
  task: opt(S.Literals(["done", "dropped"])),
  learning: opt(S.Literals(["optional", "required"])),
  handoff: opt(S.Literal("structured")),
  create: opt(S.Array(SuccessorSpec)),
});

/** Transcript levels, most kept first (ADR 0006). */
export const TRANSCRIPT_LEVELS = ["maximum", "normal", "none"] as const;
export type TranscriptLevel = (typeof TRANSCRIPT_LEVELS)[number];
export const TranscriptLevel = S.Literals(TRANSCRIPT_LEVELS);

/**
 * An experiment (ADR 0008): the channel is a router. A thread created in it is created in its lineage's arm
 * instead. An arm's static exit names `<router>/out`, a compile-time label for `out.to` that closes the segment.
 */
export const ExperimentSpec = S.Struct({
  salt: opt(Str),
  arms: S.Array(S.Struct({ id: Str, channel: Str, weight: S.Number })),
  out: S.Struct({ to: Str }),
  status: opt(S.Literals(["running", "paused", "concluded"])),
  winner: opt(Str),
});

export const ProcessSpec = S.Struct({
  prompt: opt(Str),
  policy: opt(StrList),
  run: opt(RunSpec),
  script: opt(Str),
  secrets: opt(StrList),
  timeout: opt(Str),
  on_error: opt(S.Struct({ channel: Str })),
  prompt_budget: opt(S.Number),
  max_loops: opt(S.Number),
  upgrade: opt(S.Literal("at_boundary")),
  /** How much of each run's T3 conversation is kept (ADR 0006); `maximum` when absent. */
  transcript: opt(TranscriptLevel),
  exits: opt(S.Record(Str, ExitSpec)),
  experiment: opt(ExperimentSpec),
});

export const ScheduleSpec = S.Struct({
  id: Str,
  /** One cron or several (fires when any matches): "9:00 and 15:30" needs two. */
  cron: S.Union([Str, StrList]),
  tz: opt(Str),
  catch_up: opt(Str),
  title: Str,
  body: opt(Str),
  /** false keeps the workflow (Run now still works) but stops its schedule. */
  enabled: opt(S.Boolean),
  /**
   * A swarm its run may start (ADR 0017, N4 for schedules): owned by the person `owner`, its limit at most `limit`
   * weighted tokens (the default), `max_running` at most this. An installation-admin key.
   */
  swarm: opt(S.Struct({ owner: Str, limit: S.Number, max_running: opt(S.Number) })),
  /**
   * Whose lineage its threads start (ADR 0020): in a `runs_on: owner` channel, whose agents run them. The default owner
   * when absent. An installation-admin key, as `swarm` is.
   */
  owner: opt(Str),
});

export const OpsSpec = S.Struct({
  priority: opt(S.Number),
  dispatch: opt(S.Literals(["auto", "manual", "off"])),
  /** Sensitive trees: globs over the agent handles that may be offered work here. */
  agents: opt(StrList),
  max_concurrent: opt(S.Number),
  /**
   * While a claim here runs, its wrapper runs at most this many non-lead claims in all, whatever its `capacity`: a
   * thread here waits for its wrapper to drain below it, and nothing new starts there until it ends.
   */
  hard_concurrency: opt(S.Number),
  paused: opt(S.Boolean),
  on_lost: opt(S.Literals(["hold", "requeue", "fail"])),
  lost_after: opt(Str),
  hooks: opt(S.Struct({ auth: opt(S.Literals(["standard-webhooks", "secret-url-only", "none"])) })),
  remind_after: opt(Str),
  schedules: opt(S.Array(ScheduleSpec)),
  /** How the channel lists its threads: `pile` newest activity first (the default), `queue` oldest created first. */
  order: opt(S.Literals(["pile", "queue"])),
  /**
   * Who runs its threads (ADR 0020): `pool` (the default) any holder of `work`; `owner` only the agents whose own
   * `manager:` line names the thread's lineage owner (a pooled agent, with no person as its manager, when it has none).
   */
  runs_on: opt(S.Literals(["owner", "pool"])),
  /** `deny`: no run override (`mue override`, ADR 0023), a lineage's included, and no reroute applies here. `allow` is the default. */
  run_override: opt(S.Literals(["allow", "deny"])),
  /**
   * Who may reroute this channel (`mue reroute`, ADR 0023) beside its admins: `lead`, project leads too. Never inherited:
   * each channel opens itself. `run_override: deny` refuses every reroute whatever this says.
   */
  reroute: opt(S.Literals(["lead"])),
  /**
   * Email (ADR 0019), before routing: the one address bound to this channel. Since ADR 0021 the routes live in
   * `ops/email/<domain>.yaml`; this key is read only from revisions made before (a new draft that sets it is refused).
   */
  email: opt(S.Struct({ address: Str, display_name: opt(Str), senders: opt(S.Union([S.Literal("anyone"), StrList])) })),
});

export const GrantsSpec = S.Struct({
  read: opt(StrList),
  post: opt(StrList),
  reply: opt(StrList),
  work: opt(StrList),
  /** Agents a run override may reach here (ADR 0023) beside `work`'s. It gives nothing else, and nothing is dispatched to it. */
  overflow: opt(StrList),
  claim: opt(StrList),
  admin: opt(StrList),
  /** Who sends a thread's approved email drafts (ADR 0019): nobody unless named; a person in their own session only. */
  send: opt(StrList),
});

export const AccessSpec = S.Struct({
  grants: opt(GrantsSpec),
  restricted: opt(S.Boolean),
  sensitive: opt(S.Boolean),
  content: opt(Str),
  capabilities: opt(StrList),
  secrets: opt(StrList),
});

export const ChannelFile = S.Struct({
  schema: S.Literal(1),
  id: Str,
  title: Str,
  description: opt(Str),
  extends: opt(Str),
  status: opt(S.Literals(["triage", "todo", "in_progress", "in_review", "done"])),
  /** The project slug every new thread here is tagged with (ADR 0009); inherited down the tree, `none` clears it. */
  project: opt(Str),
  process: opt(ProcessSpec),
  ops: opt(OpsSpec),
  access: opt(AccessSpec),
});

/** A `_*.yaml` base: any subset of a channel file, minus identity. */
export const BaseFile = S.Struct({
  schema: opt(S.Literal(1)),
  extends: opt(Str),
  status: opt(S.Literals(["triage", "todo", "in_progress", "in_review", "done"])),
  project: opt(Str),
  process: opt(ProcessSpec),
  ops: opt(OpsSpec),
  access: opt(AccessSpec),
});

export const MemberFile = S.Struct({
  id: Str,
  name: Str,
  kind: S.Literals(["human", "agent"]),
  role: S.Literals(["owner", "admin", "member"]),
  teams: opt(StrList),
  steward: opt(Str),
  /** Org structure (ADR 0004): who this member reports to. A manager acts where its reports act. */
  manager: opt(Str),
  /** Ignored since ADR 0002 (an agent member is its own wrapper); kept so older revisions compile. */
  hosts: opt(StrList),
  capabilities: opt(StrList),
  /**
   * The person whose own agent this is (ADR 0027), by handle: it runs on their machine and subscription, leads their
   * projects only and takes direction from them. At most one agent names a person. Mue writes it (`people.own_agent`).
   */
  own_agent_of: opt(Str),
  /**
   * The addresses a person may link a sign-in account by (ADR 0030): in lower case, each on one member's file. Whoever
   * signs in with one gets in as this person, so no claim or lead session changes them (`mayApply`).
   */
  emails: opt(StrList),
  /**
   * An agent's work filter (ADR 0009): the threads its `work` grants offer it, narrowed to those a rule matches. A rule is
   * a channel glob (`mue/**`), or a glob with `led_by: <handle>` that matches only threads whose every tagged project
   * that agent leads, by a vouched tag. Absent: every thread of its work channels.
   */
  work_filter: opt(S.Array(S.Union([Str, S.Struct({ channel: Str, led_by: opt(Str) })]))),
  /**
   * A worker class (ADR 0014): identical ephemeral wrappers of this agent enrol with its class token, at most `max` live
   * at once, each pruned after `offline_after` unheard (default 2h). An agent with the member role only, never a lead.
   */
  fleet: opt(S.Struct({ max: S.Number, offline_after: opt(Str) })),
});

export const TeamsFile = S.Struct({
  /** `manager`: everyone in the team counts as below this member (ADR 0005), as a `manager:` line does. */
  teams: S.Record(Str, S.Struct({ title: opt(Str), owner_channel: opt(Str), manager: opt(Str) })),
});

export const AttentionFile = S.Struct({
  hidden_channels: opt(StrList),
});

export const SecretDef = S.Struct({
  description: opt(Str),
  kind: opt(S.Literals(["api_key", "basic", "oauth_client", "ssh_key", "signing_key", "dynamic"])),
  /** `env` (the default): a run's environment. `server`: Mue's own use alone (`serverSecret`), never a run's and nobody's to reveal. The others are not built. */
  delivery: opt(S.Literals(["env", "egress", "broker", "server"])),
  var: opt(Str),
  script_env: opt(S.Boolean),
  agent_visible: opt(S.Boolean),
  owner: opt(Str),
  grants: opt(S.Struct({ use: opt(StrList), reveal: opt(StrList), edit: opt(StrList) })),
});
export const SecretsFile = S.Record(Str, SecretDef);
export type SecretDef = typeof SecretDef.Type;

/**
 * `databases/<name>.yaml` (ADR 0012): one database Mue manages access to. Mue logs in with the admin
 * credential (a secrets.yaml entry) to create one engine user per member holding a role, and runs every
 * member query as that member's own user, so the engine's grants decide. Credentials never leave Mue.
 */
export const DbAccess = S.Literals(["read", "write", "admin"]);
export const DatabaseFile = S.Struct({
  title: opt(Str),
  description: opt(Str),
  engine: S.Literals(["postgres", "mysql", "sqlite"]),
  /**
   * provision (default): the admin user creates one engine user per member. proxy: no provisioning; members run as
   * an existing login (their role's, else the connection's) and Mue logs who sent what. auto: provision as far as the
   * admin user is able, and proxy while a pass is incomplete (hidden fields and narrowed roles are then refused).
   */
  mode: opt(S.Literals(["provision", "proxy", "auto"])),
  connection: S.Struct({
    host: opt(Str),
    port: opt(S.Number),
    /** The database (postgres, mysql) Mue connects to. */
    database: opt(Str),
    /** sqlite: the file's absolute path on the Mue server. */
    path: opt(Str),
    ssl: opt(S.Literals(["disable", "prefer", "require", "verify-full"])),
    admin_user: opt(Str),
    /** The secrets.yaml entry holding the admin user's password. */
    admin_secret: opt(Str),
    /** proxy: the login members share when their role names none, and the secrets.yaml entry with its password. */
    user: opt(Str),
    secret: opt(Str),
    /** mysql: the host part of every member user (`'mue_ada'@'<user_host>'`); `%` when absent. */
    user_host: opt(Str),
  }),
  /** Engine names Mue creates start with it (users `<prefix><handle>`, groups `<prefix>g_<role>`); `mue_` when absent. */
  prefix: opt(Str),
  roles: S.Record(Str, S.Struct({
    /** What Mue grants (provision, auto). In proxy mode it is optional and descriptive: the login's own grants decide. */
    access: opt(DbAccess),
    /** postgres schemas, mysql databases; the connection's database (mysql) or `public` (postgres) when absent. */
    schemas: opt(StrList),
    /** Narrows the role to these tables (`table` or `schema.table`). */
    tables: opt(StrList),
    members: StrList,
    /** proxy, auto: an existing login this role's members run as (instead of the connection's), and its secret. */
    user: opt(Str),
    secret: opt(Str),
  })),
  /** Hidden fields: these columns read as **** for every member but `reveal`'s (PHI/PII out of agent context). */
  mask: opt(S.Struct({ columns: StrList, reveal: opt(StrList) })),
  /** Who reads this database's query log, besides installation admins. */
  review: opt(StrList),
  limits: opt(S.Struct({ statement_timeout: opt(Str), max_rows: opt(S.Number) })),
});
export type DatabaseFile = typeof DatabaseFile.Type;

/**
 * `telemetry/<slug>.yaml` (ADR 0018, D11): one telemetry project's policy. Absent keys take `defaultPolicy`'s values; with
 * no `issues_channel` nothing emits (events are still stored).
 */
export const TelemetryFile = S.Struct({
  /** The channel issue threads are created in. */
  issues_channel: opt(Str),
  /** Which transitions create a thread. */
  emit: opt(S.Array(S.Literals(["new", "regressed", "escalating", "guard"]))),
  /** A new issue emits once it has this many events and this many users. */
  min_events: opt(S.Number),
  min_users: opt(S.Number),
  /** New threads a project gets an hour; beyond it issues are held and listed in one digest thread. */
  new_threads_per_hour: opt(S.Number),
  /** Events stored per issue per minute; the rest are counted. */
  store_per_minute: opt(S.Number),
  /** The gate's buckets, per process: events a minute per key and per grouping hash. */
  gate_limits: opt(S.Struct({ key: opt(S.Number), fingerprint: opt(S.Number), analytics: opt(S.Number) })),
  retention_days: opt(S.Number),
  /** Scrub rules added to the built-in list: key words and value patterns (regex sources, at most 200 characters). */
  scrub: opt(S.Struct({ keys: opt(StrList), patterns: opt(StrList) })),
  /** `ca`: never dual-forwarded. */
  residency: opt(S.Literals(["any", "ca"])),
  forward: opt(S.Literals(["allowed", "blocked"])),
  allowed_origins: opt(StrList),
  /** A8: analytics events a minute across gates before Mue refuses the rest of the minute, and raw-event retention. */
  analytics: opt(S.Struct({ events_per_minute: opt(S.Number), retention_days: opt(S.Number) })),
  /** Escalating issues: last hour over `factor` × the 7-day hourly mean, with at least `min_events`. */
  escalate: opt(S.Struct({ factor: opt(S.Number), min_events: opt(S.Number) })),
  /** A10 metric alerts (issues of kind `metric`). */
  alerts: opt(S.Struct({
    channel: opt(Str), route_p95_ratio: opt(S.Number), error_rate_abs: opt(S.Number), min_requests: opt(S.Number), event_loop_p99_ms: opt(S.Number), disk_free_pct: opt(S.Number),
  })),
  /** RED split by one flag (its key), or none. */
  metrics: opt(S.Struct({ split_by_flag: opt(S.NullOr(Str)) })),
  /** P3 source maps: per-release caps, retention of unused artifacts, cold parses a minute per process, context lines. */
  sourcemaps: opt(S.Struct({
    max_artifacts: opt(S.Number), max_release_bytes: opt(S.Number), max_total_bytes: opt(S.Number), retention_days: opt(S.Number), cold_parses_per_minute: opt(S.Number), context_lines: opt(S.Number),
  })),
  /** Grouping for new issues: 2 (innermost in-app frames), or 1 to keep a project on P1's grouping. */
  grouping: opt(S.Struct({ version: opt(S.Literals([1, 2])) })),
});
export type TelemetryFile = typeof TelemetryFile.Type;

/**
 * taxonomy/tags.yaml: path rules (a rule with `read` narrows read on its folder or file), and the Docs library's tag
 * groups: `docs: tags:` declares groups (`maturity` for `maturity:draft` tags) in the order the library lists them,
 * each with an optional label and its values in order. Undeclared groups and values follow A–Z. `contacts:` is Rolodex's
 * own (ADR 0024): `tags:` its groups, declared the same way, with `labels:` naming values (`sso: SSO`), listed before any
 * other group people's tags are in; `ignore:` the addresses left out, as globs (`no-reply@*`); `agents:` the agents whose
 * runs write tags and notes there themselves, by handle (none by default). A run on a thread with outside mail only ever proposes.
 */
export const TaxonomyFile = S.Struct({
  paths: opt(S.Record(Str, S.Struct({ grants: S.Struct({ read: opt(StrList), edit: opt(StrList) }) }))),
  docs: opt(S.Struct({ tags: opt(S.Array(S.Struct({ group: Str, label: opt(Str), values: opt(StrList) }))) })),
  contacts: opt(S.Struct({
    tags: opt(S.Array(S.Struct({ group: Str, label: opt(Str), values: opt(StrList), labels: opt(S.Record(Str, Str)) }))),
    ignore: opt(StrList),
    agents: opt(StrList),
  })),
});

/** repos.yaml: remote mirrors. Push-only: fast-forward, never force. */
export const ReposFile = S.Struct({
  remotes: opt(S.Array(S.Struct({ repo: S.Literals(["workspace", "config"]), name: Str, url: Str, scope: opt(S.Literal("full")) }))),
});

/** A number, or the word that says there is no limit. */
const Amount = S.Union([S.Number, S.Literal("unlimited")]);

/** Who gets in through a sign-in provider: people whose file names them or who hold an invite; anyone of a tenant at once; or anyone of a tenant once an administrator approves. */
export const Admission = S.Literals(["invite_only", "domain_auto", "domain_approve"]);
export type Admission = typeof Admission.Type;

/** One sign-in provider (`auth: providers:` in ops/installation.yaml, ADR 0030). Every member can read that file: it names the client secret, never holds it. */
export const SsoProviderDef = S.Struct({
  /** Text, so a new type is code alone: `google` is the only one so far (`compileSso`). */
  type: Str,
  client_id: Str,
  /** A secrets.yaml entry with `delivery: server`. */
  client_secret: Str,
  /** For anyone of no listed tenant, so `invite_only` (the default) alone. */
  admission: opt(Admission),
  /** How often a signed-in person's account is checked with the provider. Default 15m. */
  refresh_check_interval: opt(Str),
  /** The longest a session lasts before its person signs in there again, however much it is used. */
  reauth_after: opt(Str),
  /** By the provider's own name for a customer (Google: the Workspace domain, verified as `hd`). `teams`: what one who joins without an invite is in. */
  tenants: opt(S.Record(Str, S.Struct({ admission: Admission, teams: opt(StrList) }))),
});

export const InstallationFile = S.Struct({
  name: opt(Str),
  default_owner: opt(Str),
  resolver: opt(Str),
  /** The channel every project's lead thread lives in (ADR 0009). */
  leads: opt(Str),
  /** Kinds whose instances are led by their owner's own agent (ADR 0027), which Mue makes for a person who has none. */
  own_agents: opt(S.Struct({
    kinds: StrList,
    /** Where they run: on people's own machines (`local_only`, the default); in the cloud (`hosted`) for who asks and an administrator approves (`local_first`), or for everyone without a machine (`cloud`). */
    policy: opt(S.Literals(["local_only", "local_first", "cloud"])),
    /** The cloud runner (ADR 0028) that runs them for whom `policy` lets it, and what each person's may spend there in a calendar month (UTC). */
    hosted: opt(S.Struct({ runner: Str, budget: S.Struct({ max: Amount, warn_at: opt(S.Number) }) })),
    /** Added to the public setup guide (`/install/agent.md`), which anyone can read without signing in. */
    setup_guidance: opt(Str),
  })),
  /** Signing in with a company account (ADR 0030). A provider's name is permanent: the accounts people link are kept under it. */
  auth: opt(S.Struct({ providers: S.Record(Str, SsoProviderDef) })),
});

/**
 * One app of a chat connector (`ops/connectors.yaml`, ADR 0016), bound to exactly one lead: a kind (`kind:`, each outside
 * thread starts an instance) or a standing project (`project:` and its `home_channel:`). Credentials live in `secret`.
 */
export const ConnectorAppDef = S.Struct({
  kind: opt(Str),
  /** Outside channels (platform IDs) where a new thread starts an instance without a mention, when `new_threads`. */
  watched_channels: opt(S.Record(Str, S.Struct({ new_threads: opt(S.Boolean) }))),
  /** A kind's: a direct message to the app goes to the sender's own instance of the kind (ADR 0026). */
  dm: opt(S.Boolean),
  project: opt(Str),
  /** The standing lead's one outside channel: its messages mirror into the lead thread, its replies go there. */
  home_channel: opt(Str),
  /** The reaction on a message that mentions the standing lead outside its home channel. Default `eyes`. */
  reaction_emoji: opt(Str),
  secret: Str,
});
export const ConnectorsFile = S.Record(Str, S.Struct({
  /** A secrets.yaml entry holding the platform's app-configuration refresh token: Mue then creates and updates each app from its manifest. */
  config_token: opt(Str),
  apps: S.Record(Str, ConnectorAppDef),
}));

/**
 * `ops/runners.yaml` (ADR 0028): the cloud accounts this server runs project leads and work on, by name. An installation admin's
 * file: it holds what an account may be asked for, never a credential (`secret` names one in secrets.yaml).
 */
export const RunnersFile = S.Record(Str, S.Struct({
  adapter: AdapterKind,
  /** The secrets.yaml entry holding the vendor's API key. */
  secret: Str,
  /** Another address of the vendor's API: its data region, or a test's. */
  base_url: opt(Str),
  /** The agents whose leads it runs, and with `work` their work, by handle. */
  agents: StrList,
  /** `modes`: Devin's alone, the ones a run may name as `options.devin_mode`; the first is what one that names none gets (`fusion` when absent). */
  runs: S.Array(S.Struct({ model: Str, efforts: opt(StrList), modes: opt(StrList) })),
  workspaces: StrList,
  /** The vendor's environments, by the name Mue calls each; Devin's, which may be left out, are the repositories a session opens (`owner/name`). */
  environments: opt(S.Record(Str, Str)),
  /** Which of them a computer is made from when the channel's `run.environment` names none: needed only when there are several. */
  environment: opt(Str),
  /** The most access an agent gets there (a T3 runtime mode): one that asks for more does not start. */
  runtime_mode: Str,
  /** How many of its leads are awake at once. */
  capacity: opt(Amount),
  /** The most all that it runs spends in a calendar month (UTC), in what its vendor counts: then it is blocked. */
  max_budget: opt(Amount),
  /** It takes its agents' work too, only with this: how many claims at once, beside its leads (1), and what each may spend at most. */
  work: opt(S.Struct({ capacity: opt(Amount), budget: S.Struct({ max: Amount }) })),
}));

/**
 * `ops/email.yaml` (ADR 0019): the installation's email setup. Mail to `<address>@<inbound_subdomain>.<domain>` (`in` unless
 * set; `""` for `<address>@<domain>`) arrives
 * through SES in `region` (receipt rule → S3 `bucket`/`prefix` → SNS `inbound_topic`); sent mail goes out through
 * `SendRawEmail` with `configuration_set`, whose events come back on `events_topic`. The server's own AWS credentials
 * (the instance role) unless `secret` names a secrets.yaml entry holding `<access key id>:<secret access key>`.
 */
export const EmailFile = S.Struct({
  domain: Str,
  inbound_subdomain: opt(Str),
  transport: opt(S.Literal("ses")),
  region: opt(Str),
  bucket: Str,
  prefix: opt(Str),
  inbound_topic: Str,
  events_topic: Str,
  configuration_set: Str,
  secret: opt(Str),
  limits: opt(S.Struct({
    /** Deliveries a minute per channel address; more are quarantined. */
    per_address_minute: opt(S.Number),
    /** Deliveries an hour per sender address; more are quarantined. */
    per_sender_hour: opt(S.Number),
    /** The largest message taken, in bytes (at most 25 MB). */
    max_bytes: opt(S.Number),
  })),
});
export type EmailFile = typeof EmailFile.Type;

/** Where a route's mail lands, and as whom it is answered: `senders` is `anyone` (the default) or sender domains. */
const EmailLanding = { channel: Str, display_name: opt(Str), senders: opt(S.Union([S.Literal("anyone"), StrList])) };

/**
 * `ops/email/<domain>.yaml` (ADR 0021): the inbound routing table for `<inbound>` (the domain itself when
 * `inbound_subdomain` is `""`, else `<inbound_subdomain>.<domain>`). Each route is an
 * exact `address` (a local part) or a `pattern` (one `*` standing for one or more of `[a-z0-9._-]`), mapped to a
 * channel; `catch_all` takes what nothing else matches. Exact first, then the pattern with the longest literal part,
 * then the catch-all. On the domain itself, admin, administrator, hostmaster, postmaster and webmaster are reserved (a
 * certificate authority's addresses): no route takes them, and an exact route for one is refused. Installation admins
 * only, like `ops/email.yaml`.
 */
export const EmailRoutesFile = S.Struct({
  routes: opt(S.Array(S.Struct({ address: opt(Str), pattern: opt(Str), ...EmailLanding }))),
  catch_all: opt(S.Union([Str, S.Struct(EmailLanding)])),
});

/** Front matter of a lead template, `policies/leads/<name>.md` (ADR 0009): the body is the lead's standing prompt. */
export const LeadTemplateMeta = S.Struct({
  title: Str,
  description: Str,
  /** Run settings for the lead; a project's `lead_model` / `lead_effort` override them. */
  model: opt(Str),
  effort: opt(Str),
  /** A whole run in their place; a project's `lead_run` overrides it. */
  run: opt(LeadRunSpec),
});

/** `environments/<name>/environment.yaml` (ADR 0029), beside the scripts that set the machine up. Installation admins only. */
export const EnvironmentFile = S.Struct({
  description: Str,
  /** Advisory labels, for people and agents to read: nothing is matched on them. */
  provides: opt(StrList),
});

export type ChannelFile = typeof ChannelFile.Type;
export type BaseFile = typeof BaseFile.Type;
export type ProcessSpec = typeof ProcessSpec.Type;
export type RunSpec = typeof RunSpec.Type;
export type OpsSpec = typeof OpsSpec.Type;
export type AccessSpec = typeof AccessSpec.Type;
export type ExitSpec = typeof ExitSpec.Type;
export type SuccessorSpec = typeof SuccessorSpec.Type;
export type ExperimentSpec = typeof ExperimentSpec.Type;
export type AskSpec = typeof AskSpec.Type;
export type FieldSpec = typeof FieldSpec.Type;
export type MemberFile = typeof MemberFile.Type;
export type GrantKey = "read" | "post" | "reply" | "work" | "overflow" | "claim" | "admin" | "send";
export const GRANT_KEYS: readonly GrantKey[] = ["read", "post", "reply", "work", "overflow", "claim", "admin", "send"];

export function decode<A>(schema: S.Codec<A, unknown>, value: unknown): A {
  return S.decodeUnknownSync(schema)(value, { onExcessProperty: "error" });
}
