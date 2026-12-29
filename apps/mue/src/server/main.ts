#!/usr/bin/env bun
// mue-server: API, web and migrations. `dev` runs a local cluster as the current user.
import { createBunWebSocket } from "hono/bun";
import { mkdirSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { issueTicket } from "./auth.ts";
import { backup } from "./backup.ts";
import { active, bootstrap, dropContactAgents, dropContacts, dropDms, dropReroutes, dropRunAdapters, dropRunOptions, dropRunOverrides } from "./config.ts";
import { makeCtx, type Ctx } from "./context.ts";
import { connect, connectTelemetry, migrate, type Sql } from "./db.ts";
import { mayOffer, Tailer } from "./events.ts";
import { storeFrom, sweepFiles } from "./files.ts";
import { buildApp, isLoopback, type SelfTelemetry } from "./http.ts";
import { ensureDatabase, startCluster } from "./pgcluster.ts";
import { seedFiles } from "./seed.ts";
import { sweep } from "./work.ts";
import { reconcileProjects } from "./content.ts";
import { opsTick } from "./schedule.ts";
import { emailTick } from "./email.ts";
import { syncAll } from "./databases.ts";
import { SlackAdapter } from "../connectors/slack/adapter.ts";
import { ConnectorCore } from "./connectors.ts";
import { emitTransitions, telemetrySweep } from "./telemetry-issues.ts";
import { telemetryLeader, telemetryMinute } from "./telemetry-leader.ts";
import { stampMapsUsed } from "./telemetry-sourcemaps.ts";
import { selfMetrics } from "./telemetry-self-metrics.ts";
import { gatewayPort, previewDomain } from "../domain/previews.ts";
import { previewGateway, Tunnels } from "./preview-gateway.ts";
import { startupClock } from "./startup.ts";
import { dropOwnAgents, dropOwnAgentSetup, noticeOfflineOwnAgents } from "./own-agents.ts";
import { dropBudgets, dropDevin, dropHostedAssistants, dropRunners, dropWork } from "./runners/admin.ts";
import { adapterFor, RunnerLoop } from "./runners/loop.ts";
import { VERSION } from "../version.ts";

/** Startup's phases, logged in one line once the server listens. The first is the process start and these imports. */
const startup = startupClock();
startup.done("load");

const HOME = process.env["MUE_HOME"] ?? `${process.env["HOME"]}/.mue`;
const PORT = Number(process.env["MUE_PORT"] ?? 7420);
/** This machine alone, unless it is told to listen further (`MUE_HOST=0.0.0.0`, or one address). */
const HOST = process.env["MUE_HOST"] || "127.0.0.1";

function lanAddress(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === "IPv4" && !a.internal && /^(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))/.test(a.address) && !a.address.startsWith("172.17.")) return a.address;
    }
  }
  return "localhost";
}

/** The work pool and the telemetry pool (ADR 0018, D8), on the same database. */
async function openDb(): Promise<{ sql: Sql; tsql: Sql }> {
  const url = process.env["MUE_DATABASE_URL"];
  if (url) return { sql: connect({ url }), tsql: connectTelemetry({ url }) };
  mkdirSync(`${HOME}/pg`, { recursive: true });
  const cluster = await startCluster(`${HOME}/pg`, Number(process.env["MUE_PG_PORT"] ?? 54329));
  await ensureDatabase(cluster, "mue");
  const at = { host: cluster.socketDir, port: cluster.port, database: "mue" };
  return { sql: connect(at), tsql: connectTelemetry(at) };
}

async function ensureSeeded(ctx: Ctx, owner: string, name: string): Promise<void> {
  const [row] = await ctx.sql`select 1 from config_active`;
  if (row) return;
  const rev = await bootstrap(ctx, await seedFiles({ handle: owner, name }));
  console.log(`seeded configuration ${rev} with owner @${owner}`);
}

async function loginUrl(ctx: Ctx, handle: string, hours?: number): Promise<string> {
  const snap = await active(ctx);
  const id = snap.byHandle.get(handle);
  if (!id) throw new Error(`no member @${handle}`);
  return `${ctx.publicUrl}/login?t=${await issueTicket(ctx, "login", id, null, hours ? `${hours} hours` : undefined)}`;
}

/**
 * Mue's own telemetry (ADR 0018, D13): off unless `MUE_TELEMETRY_DSN` is set (the SDK is loaded only then). The release
 * is this version, with the checkout's commit when git can tell; the environment `MUE_ENV`, else production.
 */
/** This version, with the checkout's commit when git can tell (`MUE_RELEASE` overrides: the B14 bench sets v1/v2/v3). */
function selfRelease(): string {
  if (process.env["MUE_RELEASE"]) return process.env["MUE_RELEASE"];
  try {
    const head = Bun.spawnSync(["git", "rev-parse", "--short=12", "HEAD"], { cwd: import.meta.dir, stdout: "pipe", stderr: "ignore" });
    if (head.exitCode === 0) return `${VERSION}+${head.stdout.toString().trim()}`;
  } catch {
    // A compiled binary has no checkout: the version alone.
  }
  return VERSION;
}

async function selfTelemetry(): Promise<SelfTelemetry | undefined> {
  const dsn = process.env["MUE_TELEMETRY_DSN"];
  if (!dsn) return undefined;
  const release = selfRelease();
  const environment = process.env["MUE_ENV"] || "production";
  try {
    const { init } = await import("../sdk/telemetry.ts");
    // Only unhandled 500s are reported (http.ts); the process's own fatal errors stay as they are.
    return { client: init({ dsn, release, environment, autoCapture: false }), dsn, release, environment };
  } catch (e) {
    console.error(`MUE_TELEMETRY_DSN ignored: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}

async function serve(ctx: Ctx): Promise<void> {
  // Every project has a live owner before the first request (ADR 0009, I-2).
  await reconcileProjects(ctx);
  startup.done("workspace");
  const tailer = new Tailer(ctx.sql);
  await tailer.start();
  startup.done("tail");
  const { upgradeWebSocket, websocket } = createBunWebSocket();
  const webDir = new URL("../../dist/web", import.meta.url).pathname;
  // Chat connectors (ADR 0016) run in this process: their adapters register with the core, whose outboxes follow the tail.
  const connectors = new ConnectorCore(ctx);
  connectors.attach(tailer);
  const slack = new SlackAdapter(ctx, connectors);
  const telemetry = await selfTelemetry();
  // Mue's own RED and vitals (P2, A10), written to its own telemetry project every minute; `MUE_METRICS=0` turns them off.
  const release = selfRelease();
  const metrics = process.env["MUE_METRICS"] === "0" ? undefined : selfMetrics(ctx, { release, home: HOME });
  // Live previews (ADR 0022): the wrappers' tunnels end here, and a listener of their own serves what they carry.
  const tunnels = new Tunnels();
  if (ctx.previewDomain) {
    const at = gatewayPort(process.env["MUE_PREVIEW_PORT"], PORT);
    try {
      if ("problem" in at) throw new Error(`MUE_PREVIEW_PORT: ${at.problem}`);
      await previewGateway(ctx, tunnels, { port: at.port, tailer });
      console.log(`live previews on *.${ctx.previewDomain}, from 127.0.0.1:${at.port}`);
    } catch (e) {
      // Mue itself does not depend on them.
      delete ctx.previewDomain;
      console.error(`live previews stay off: ${e instanceof Error ? e.message : e}`);
    }
  }
  const app = buildApp(ctx, { tailer, upgradeWebSocket, webDir, tunnels, connectors, slack, ...(telemetry ? { telemetry } : {}), ...(metrics ? { metrics } : {}) });
  Bun.serve({ port: PORT, hostname: HOST, fetch: app.fetch, websocket, idleTimeout: 60 });
  startup.done("app");
  console.log(startup.line());
  // Not awaited: Slack never holds up the server, and Slack's request-URL check reaches it while an app is created.
  void slack.start();
  // Wake long-polls on any committed change that may offer them something, including other nodes'.
  tailer.subscribe((events) => {
    if (events.some((e) => mayOffer(e.kind))) ctx.wake("tail");
  });
  // The telemetry sweep (ADR 0018, D7) runs hourly under the sweeper's leader lock, first at start (partitions ahead).
  let telemetrySwept = 0;
  const telemetryHourly = async () => {
    if (Date.now() - telemetrySwept < 60 * 60_000) return;
    telemetrySwept = Date.now();
    await telemetrySweep(ctx).then((r) => r.skipped.length && console.error(`telemetry sweep: lock busy, retried next hour: ${r.skipped.join(", ")}`))
      .catch((e) => console.error("telemetry sweep", e instanceof Error ? e.message : e));
  };
  // Leads on cloud accounts (ADR 0028), driven by the one node that holds their lease; nothing runs without ops/runners.yaml.
  new RunnerLoop(ctx).start();
  let ownAgentsLooked = 0;
  setTimeout(function tick() {
    sweep(ctx, async () => {
      await opsTick(ctx);
      // Email (ADR 0019): staged mail whose notification was lost, the 30-day prune, the outbound drain.
      await emailTick(ctx).catch((e) => console.error("email tick", e instanceof Error ? e.message : e));
      await telemetryHourly();
      // Own agents (ADR 0027): a person whose agent's machine is gone while their message waits is told, once.
      if (Date.now() - ownAgentsLooked >= 60_000) {
        ownAgentsLooked = Date.now();
        await noticeOfflineOwnAgents(ctx).catch((e) => console.error("own agents", e instanceof Error ? e.message : e));
      }
    }).catch((e) => console.error("sweeper", e)).finally(() => setTimeout(tick, 15_000));
  }, 5_000);
  // P2's leader jobs (analytics rollups, statement digests, alerts, escalation, the guard) every minute, on their own
  // lock and loop on the telemetry pool: never inside the sweep above (S1).
  setTimeout(function telemetryTick() {
    // P3: every process stamps the source maps its cache used this minute (retention reads `last_used_at`), off ingest.
    void stampMapsUsed(ctx).catch((e) => console.error("telemetry sourcemaps stamp", e instanceof Error ? e.message : e));
    telemetryLeader(ctx, () => telemetryMinute(ctx, { release })).then((made) => made && ctx.telemetryWake())
      .catch((e) => console.error("telemetry leader", e instanceof Error ? e.message : e)).finally(() => setTimeout(telemetryTick, 60_000));
  }, 5_000);
  // The telemetry emitter (D5): after an ingest commit that wrote a `new` or `regressed` transition, and every 5 s.
  // One run at a time here; across nodes its own advisory lock keeps it to one leader.
  let emitting = false;
  let again = false;
  const emitNow = () => {
    if (emitting) {
      again = true;
      return;
    }
    emitting = true;
    emitTransitions(ctx).catch((e) => console.error("telemetry emitter", e instanceof Error ? e.message : e)).finally(() => {
      emitting = false;
      if (again) {
        again = false;
        emitNow();
      }
    });
  };
  ctx.telemetryWake = emitNow;
  setInterval(emitNow, 5_000);
  // Databases (ADR 0012): provisioned after every configuration change and suspension, and every ten minutes
  // (a table created since is granted, drift on the engine is put back).
  let dbTimer: ReturnType<typeof setTimeout> | null = null;
  const dbSoon = () => {
    if (dbTimer) clearTimeout(dbTimer);
    dbTimer = setTimeout(() => void syncAll(ctx), 2_000);
  };
  tailer.subscribe((events) => {
    if (events.some((e) => e.kind === "config.activated" || e.kind === "member.suspended" || e.kind === "member.restored")) dbSoon();
  });
  dbSoon();
  setInterval(dbSoon, 10 * 60_000);
  // Uploads no message took within a day (ADR 0011).
  setInterval(() => void sweepFiles(ctx).catch((e) => console.error("file sweep", e)), 60 * 60_000);
  console.log(`mue-server listening on ${ctx.publicUrl}`);
}

const [cmd, ...args] = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const { sql, tsql } = await openDb();
startup.done("db");
await migrate(sql);
startup.done("migrate");
const ctx = makeCtx(sql, HOME, process.env["MUE_PUBLIC_URL"] ?? `http://${isLoopback(HOST) ? "localhost" : lanAddress()}:${PORT}`, storeFrom(process.env["MUE_UPLOADS"], HOME), tsql);
const previews = previewDomain(process.env["MUE_PREVIEW_DOMAIN"], ctx.publicUrl);
if (previews.problem) console.error(`MUE_PREVIEW_DOMAIN ignored, live previews stay off: ${previews.problem}`);
if (previews.domain) ctx.previewDomain = previews.domain;

switch (cmd) {
  case "dev": {
    const owner = flag("owner") ?? process.env["USER"] ?? "owner";
    await ensureSeeded(ctx, owner, flag("name") ?? owner);
    await serve(ctx);
    console.log(`open ${await loginUrl(ctx, owner)}`);
    break;
  }
  case "serve":
    await serve(ctx);
    break;
  case "admin": {
    const [sub, a1] = args;
    const leftAtDevin = (left: string[]) => left.length && console.log(`these sessions could not be stopped, stop them at Devin: ${left.join(", ")}`);
    if (sub === "setup") {
      await ensureSeeded(ctx, flag("owner") ?? process.env["USER"] ?? "owner", flag("name") ?? flag("owner") ?? "Owner");
    } else if (sub === "login-url") {
      // On the server host only; --hours lengthens the single-use link (default 15 minutes).
      console.log(await loginUrl(ctx, a1 ?? process.env["USER"] ?? "", flag("hours") ? Number(flag("hours")) : undefined));
    } else if (sub === "ticket") {
      // mue-server admin ticket <cli-login|host> <handle>
      const purpose = a1 as "cli-login" | "host";
      const handle = args[2] ?? "";
      const snap = await active(ctx);
      const id = snap.byHandle.get(handle);
      if (!id) throw new Error(`no member '${handle}'`);
      if (purpose === "host" && snap.members.get(id)?.kind !== "agent") throw new Error(`@${handle} is not an agent`);
      console.log(await issueTicket(ctx, purpose, id, null));
    } else if (sub === "install-units") {
      // systemd user units: the server from this checkout, the wrapper
      // from the installed mue binary (or this checkout). Enable with systemctl --user.
      const dir = `${process.env["HOME"]}/.config/systemd/user`;
      mkdirSync(dir, { recursive: true });
      const app = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
      const bun = Bun.which("bun") ?? "bun";
      const mue = Bun.which("mue") ?? `${bun} ${app}/src/cli/main.ts`;
      await Bun.write(`${dir}/mue-server.service`, `[Unit]
Description=Mue server
After=network-online.target

[Service]
WorkingDirectory=${app}
Environment=MUE_HOME=${HOME}
ExecStart=${bun} ${app}/src/server/main.ts serve
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`);
      // One wrapper per agent member (ADR 0002): mue-host@<handle> keeps its state in ~/.mue/host-<handle>. `mue host service`
      // writes the same unit for one home (src/host/service.ts): change both together.
      await Bun.write(`${dir}/mue-host@.service`, `[Unit]
Description=Mue wrapper for @%i
After=mue-server.service

[Service]
Environment=MUE_HOST_HOME=%h/.mue/host-%i
ExecStart=${mue} host run
# Draining keeps T3 runs going: only the wrapper process is stopped.
KillMode=process
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`);
      console.log(`wrote ${dir}/mue-server.service and mue-host@.service\nnext: systemctl --user daemon-reload && systemctl --user enable --now mue-server mue-host@<agent>\n(one mue-host@<agent> per enrolled agent; loginctl enable-linger $USER to run without a login session)`);
    } else if (sub === "backup") {
      // Everything a restore needs: the database, the Git repos, the installation key (secrets) and local uploads.
      const dest = a1 ?? `${HOME}/backups/mue-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}`;
      const url = process.env["MUE_DATABASE_URL"];
      const pg = url ? [url] : ["-h", `${HOME}/pg/sock`, "-p", String(process.env["MUE_PG_PORT"] ?? 54329), "mue"];
      console.log(backup(HOME, dest, pg, process.env["MUE_UPLOADS"]));
    } else if (sub === "drop-run-adapters") {
      // Before putting back a server from before ADR 0023 (docs/agents.md, Run adapters).
      const { revisions } = await dropRunAdapters(ctx);
      console.log(`took adapter: t3code out of ${revisions} configuration revision${revisions === 1 ? "" : "s"}: start the older server now`);
    } else if (sub === "drop-run-options") {
      // Before putting back a server from before run options (docs/agents.md, Run options).
      const { revisions } = await dropRunOptions(ctx);
      console.log(`took T3 Code runs' options out of ${revisions} configuration revision${revisions === 1 ? "" : "s"}: start the older server now`);
    } else if (sub === "drop-run-overrides") {
      // Before putting back a server from before run overrides (docs/agents.md, Run overrides).
      const { revisions, threads } = await dropRunOverrides(ctx);
      console.log(`ended ${threads} run override${threads === 1 ? "" : "s"}, and took overflow, run_override, run options and lead template runs out of ${revisions} configuration revision${revisions === 1 ? "" : "s"}: start the older server now`);
    } else if (sub === "drop-reroutes") {
      // Before putting back a server from before channel reroutes (docs/agents.md, Channel reroutes).
      const { revisions, reroutes } = await dropReroutes(ctx);
      console.log(`lifted ${reroutes} reroute${reroutes === 1 ? "" : "s"}, and took ops.reroute and run options out of ${revisions} configuration revision${revisions === 1 ? "" : "s"}: start the older server now`);
    } else if (sub === "drop-contacts") {
      // Before putting back a server from before Rolodex (docs/integrations.md, Rolodex).
      const { revisions } = await dropContacts(ctx);
      console.log(`took contacts: out of ${revisions} configuration revision${revisions === 1 ? "" : "s"}: start the older server now`);
    } else if (sub === "drop-contact-agents") {
      // Before putting back a server from before agents wrote in Rolodex (docs/integrations.md, Rolodex).
      const { revisions } = await dropContactAgents(ctx);
      console.log(`took contacts.agents: out of ${revisions} configuration revision${revisions === 1 ? "" : "s"}: start the older server now`);
    } else if (sub === "drop-dms") {
      // Before putting back a server from before Slack DM assistants (docs/integrations.md, Slack).
      const { revisions, links } = await dropDms(ctx);
      console.log(`unlinked ${links} direct message conversation${links === 1 ? "" : "s"}, and took dm: out of ${revisions} configuration revision${revisions === 1 ? "" : "s"}: start the older server now`);
    } else if (sub === "drop-own-agents") {
      // Before putting back a server from before own agents (docs/agents.md, Own agents).
      const { revisions, agents } = await dropOwnAgents(ctx);
      console.log(`suspended ${agents} own agent${agents === 1 ? "" : "s"}, and took own_agents: and own_agent_of: out of ${revisions} configuration revision${revisions === 1 ? "" : "s"}: start the older server now`);
    } else if (sub === "drop-own-agent-setup") {
      // Before putting back a server from before the setup guide (docs/agents.md, Own agents).
      const { revisions } = await dropOwnAgentSetup(ctx);
      console.log(`took own_agents.policy and setup_guidance out of ${revisions} configuration revision${revisions === 1 ? "" : "s"}: start the older server now`);
    } else if (sub === "drop-hosted-assistants") {
      // Before putting back a server from before hosted assistants (docs/agents.md, Own agents).
      const { revisions, left } = await dropHostedAssistants(ctx);
      console.log(`took hosted assistants out of ${revisions} configuration revision${revisions === 1 ? "" : "s"}: start the older server now`);
      leftAtDevin(left);
    } else if (sub === "drop-runners" && a1 === "--budgets") {
      // Before putting back a server with cloud runners and without budgets (docs/agents.md, Cloud runners).
      const { revisions, stopped, left } = await dropBudgets(ctx);
      console.log(`took budget: and max_budget: out of ${revisions} configuration revision${revisions === 1 ? "" : "s"}: start the older server now`);
      if (stopped.length) console.log(`stopped ${stopped.join(", ")}, since that server holds no budget: start each again with mue runner-start <runner>`);
      leftAtDevin(left);
    } else if (sub === "drop-runners" && a1 === "--work") {
      // Before putting back a server that runs leads on cloud runners and no work (docs/agents.md, Cloud runners).
      const { revisions, ended, left } = await dropWork(ctx);
      console.log(`ended ${ended} work claim${ended === 1 ? "" : "s"} on cloud runners, and took work: and environment: out of ${revisions} configuration revision${revisions === 1 ? "" : "s"}: start the older server now`);
      leftAtDevin(left);
    } else if (sub === "drop-runners" && a1 === "--devin") {
      // Before putting back a server that runs Factory alone (docs/agents.md, Cloud runners).
      const { revisions, left } = await dropDevin(ctx);
      console.log(`ended the Devin runners' runs, and took them and Devin runs out of ${revisions} configuration revision${revisions === 1 ? "" : "s"}: start the older server now`);
      leftAtDevin(left);
    } else if (sub === "drop-runners" && a1 !== undefined) {
      throw new Error(`drop-runners takes --devin, --work, --budgets or nothing, not ${a1}: without it, every runner and its computers go`);
    } else if (sub === "drop-runners") {
      // Before putting back a server from before cloud runners (docs/agents.md, Cloud runners).
      const { revisions, left } = await dropRunners(ctx, adapterFor);
      console.log(`ended the runners' wakes and keys, and took runners.yaml and cloud runs out of ${revisions} configuration revision${revisions === 1 ? "" : "s"}: start the older server now`);
      if (left.length) console.log(`these computers and sessions are left, delete or stop them at the vendor: ${left.join(", ")}`);
    } else {
      console.log("usage: mue-server admin setup|login-url <handle>|ticket <cli-login|host> <handle>|install-units|backup [dir]|drop-run-adapters|drop-run-options|drop-run-overrides|drop-reroutes|drop-contacts|drop-contact-agents|drop-dms|drop-own-agents|drop-own-agent-setup|drop-hosted-assistants|drop-runners [--devin|--work|--budgets]");
    }
    await tsql.end();
    await sql.end();
    break;
  }
  default:
    console.log("usage: mue-server dev [--owner <handle>] | serve | admin …");
    await tsql.end();
    await sql.end();
}
