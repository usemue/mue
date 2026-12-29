// Connecting the machine a person's own agent runs on, with one approval and no secret to copy (ADR 0027). The machine asks
// (`mue host connect`, signed in as nobody) and gets a link and a check code to show, and a secret it keeps. The person opens
// the link signed in to Mue, sees which machine it is, chooses the model and workspace, and approves. The machine then
// trades its secret, once, for its wrapper's session: the one a host ticket gives, and nothing more.
import { ownAgentOf, ownSession, refuse, type Actor } from "../domain/access.ts";
import { newId, randomToken, sha256 } from "../domain/ids.ts";
import { conflict, invalid, Problem } from "../domain/problem.ts";
import { isAdvertRun, isRunName, runKeysFor } from "../domain/run-key.ts";
import type { LeadRun } from "../domain/runs.ts";
import { mintSession } from "./auth.ts";
import { active, stillActs } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import { emit } from "./events.ts";
import { leadWrapper } from "./leadlane.ts";
import { chosenRun, ensureOwnAgent, keepRun, noOwnAgents, type Offered } from "./own-agents.ts";
import { wrapperOffline } from "./wrapper-online.ts";

const MINUTES = 15;
/** Anyone may ask, so what is kept for them is bounded: one ask's size, and the live asks of one address and of all. */
export const MAX_ASK_BYTES = 64 * 1024;
const PER_CLIENT = 20;
const IN_ALL = 500;
const MAX_KEYS = 2_000;
const MAX_WORKSPACES = 500;
/** No letters or digits that look alike. */
const CHECK_LETTERS = "ACDEFGHJKLMNPQRTUVWXY34679";

const checkCode = () => {
  const c = [...crypto.getRandomValues(new Uint32Array(4))].map((n) => CHECK_LETTERS[n % CHECK_LETTERS.length]);
  return `${c[0]}${c[1]}-${c[2]}${c[3]}`;
};
const gone = () => new Problem(404, "connect_gone", "this request was used or is older than 15 minutes: run mue host connect again", { ui: "This link was already used or is older than 15 minutes. Ask your agent for a new one." });
const bad = (path: string, message: string) => invalid("bad_field", `${path}: ${message}`, { invalid: [{ path, message }] });

/**
 * Text a machine says about itself, for a person to read: no control or invisible characters, and short, cut between
 * characters. Half a surrogate pair is refused, as in a name: Postgres takes none.
 */
const said = (body: Record<string, unknown>, key: string, max: number) => {
  const v = body[key];
  if (typeof v !== "string") return "";
  if (!v.isWellFormed()) throw bad(key, "not valid Unicode text");
  return [...v.replace(/\p{C}/gu, "").trim()].slice(0, max).join("");
};

/** What a machine offers, read strictly: it is not signed in, and a person is to choose from it. */
function offersOf(body: Record<string, unknown>): Offered {
  const { runs, workspaces } = body;
  if (!Array.isArray(runs) || !runs.every(isAdvertRun)) throw bad("runs", "a list of {provider, model, efforts}");
  if (runs.reduce((n: number, r) => n + (r.efforts?.length || 1), 0) > MAX_KEYS) throw bad("runs", `at most ${MAX_KEYS} runs`);
  if (!Array.isArray(workspaces) || workspaces.length > MAX_WORKSPACES || !workspaces.every(isRunName)) throw bad("workspaces", `a list of at most ${MAX_WORKSPACES} names`);
  if (!runs.length) throw invalid("nothing_offered", "this machine offers no model: sign in to an agent T3 Code can run (Claude Code, Codex, …), then connect again");
  if (!workspaces.length) throw invalid("nothing_offered", "this machine offers no workspace: add a folder with a Git repository as a T3 Code project, then connect again");
  return { runs: runKeysFor({ runs }), workspaces };
}

/** A machine asks. `client` is where from. Answers the link and check code to show, and the secret to collect with. */
export async function askToConnect(ctx: Ctx, body: Record<string, unknown>, client: string) {
  // Off, and nobody has one: no one here could approve it. Whoever has one still connects its machine with the key out.
  const snap = await active(ctx);
  if (!snap.installation.own_agents?.kinds.length && ![...snap.members.values()].some((m) => m.own_agent_of)) throw noOwnAgents();
  const offers = offersOf(body);
  // What the machine's agent proposes is preselected for the person; what it does not offer is a mistake to say now.
  for (const [key, list] of [["run", offers.runs], ["workspace", offers.workspaces]] as const) {
    if (body[key] !== undefined && !list.includes(body[key] as string)) throw invalid(`${key}_not_offered`, `this machine does not offer that ${key}; it offers ${list.slice(0, 50).join(", ")}${list.length > 50 ? ", …" : ""}`);
  }
  const machine = {
    name: said(body, "name", 100) || "(no name)", os: said(body, "os", 20), arch: said(body, "arch", 20), runtime_mode: said(body, "runtime_mode", 40),
    ...(body["run"] !== undefined ? { run: body["run"] } : {}), ...(body["workspace"] !== undefined ? { workspace: body["workspace"] } : {}),
  };
  const code = randomToken(24), secret = randomToken(24), check = checkCode();
  await tx(ctx.sql, async (t) => {
    // One ask at a time, so a burst never passes the caps.
    await t`select pg_advisory_xact_lock(hashtext('agent_connects'))`;
    await t`delete from agent_connects where expires_at < now()`;
    const [n] = await t<{ mine: number; all: number }[]>`select count(*) filter (where client = ${client})::int mine, count(*)::int "all" from agent_connects`;
    if (n!.mine >= PER_CLIENT || n!.all >= IN_ALL) throw new Problem(429, "too_many_connects", "too many machines are asking to connect right now: try again in 15 minutes");
    await t`insert into agent_connects (id, code_hash, secret_hash, check_code, machine, offers, client, expires_at)
            values (${newId("ac")}, ${sha256(code)}, ${sha256(secret)}, ${check}, ${t.json(machine as never)}, ${t.json(offers as never)}, ${client}, now() + ${`${MINUTES} minutes`}::interval)`;
  });
  return { url: `${ctx.publicUrl}/agent/connect?code=${code}`, check, secret, expires_in_s: MINUTES * 60 };
}

interface Ask {
  id: string; check_code: string; client: string; created_at: Date; offers: Offered;
  machine: { name: string; os: string; arch: string; runtime_mode: string; run?: string; workspace?: string };
  approved_by: string | null; agent_id: string | null; run: LeadRun | null; refused_at: Date | null; collected_at: Date | null;
}

/** What a link asks its reader to approve. Once someone approved, only they still see it. */
export async function viewConnect(ctx: Ctx, actor: Actor, code: string) {
  const snap = await active(ctx);
  if (!ownSession(actor) || snap.members.get(actor.memberId)?.kind !== "human") throw refuse(snap, actor, "a person looks at a machine's request from their own session");
  const [r] = await ctx.sql<Ask[]>`select * from agent_connects where code_hash = ${sha256(code)} and expires_at > now()`;
  if (!r || (r.approved_by && r.approved_by !== actor.memberId)) throw gone();
  const agent = ownAgentOf(snap, actor.memberId);
  return {
    state: r.refused_at ? "refused" as const : r.collected_at ? "connected" as const : r.approved_by ? "approved" as const : "waiting" as const,
    check: r.check_code, machine: r.machine, from: r.client, asked_at: r.created_at, ...r.offers,
    // Approving signs out the machine it runs on now.
    agent: agent ? { handle: agent.handle, replaces: wrapperOffline(await leadWrapper(ctx.sql, agent.id)) === null } : null,
  };
}

/**
 * The person's answer, in their own browser session only (never the CLI, which may be an agent's hands, a claim, a lead or
 * a chat). Approved with a run and workspace the machine offers, it waits for the machine to collect: until then nothing
 * of the agent's changes, so a machine that never comes back leaves the one before connected as it was.
 */
export async function answerConnect(ctx: Ctx, actor: Actor, input: { code: string; approve: boolean; run?: string | undefined; workspace?: string | undefined }) {
  const snap = await active(ctx);
  if (actor.sessionKind !== "browser" || actor.untrusted || snap.members.get(actor.memberId)?.kind !== "human") throw refuse(snap, actor, "a person approves a machine for their own agent, signed in to Mue in a browser");
  const hash = sha256(input.code);
  const [r] = await ctx.sql<Ask[]>`select * from agent_connects where code_hash = ${hash} and expires_at > now() and approved_by is null and refused_at is null`;
  if (!r) throw gone();
  if (!input.approve) {
    await ctx.sql`update agent_connects set refused_at = now() where id = ${r.id} and approved_by is null and refused_at is null`;
    return viewConnect(ctx, actor, input.code);
  }
  const run = chosenRun(r.offers, { run: input.run ?? "", workspace: input.workspace ?? "" });
  const agent = await ensureOwnAgent(ctx, actor);
  await tx(ctx.sql, async (t) => {
    await stillActs(ctx, t, actor);
    // The machine has the whole time again from here to collect.
    const [ok] = await t`update agent_connects set approved_by = ${actor.memberId}, agent_id = ${agent.id}, run = ${t.json(run as never)}, expires_at = now() + ${`${MINUTES} minutes`}::interval
                         where id = ${r.id} and expires_at > now() and approved_by is null and refused_at is null returning 1`;
    if (!ok) throw gone();
    await emit(t, { kind: "own_agent.approved", actor_id: actor.memberId, payload: { member_id: agent.id, machine: r.machine.name } });
  });
  return viewConnect(ctx, actor, input.code);
}

/**
 * The machine asks whether it was approved: `waiting`, or, once, its wrapper's session. The person's choice takes effect
 * in the same transaction, and the machine their agent ran on before is signed out (`mintSession`).
 */
export async function collectConnect(ctx: Ctx, secret: string, device: string | null): Promise<{ state: "waiting" } | { state: "connected"; token: string; member_id: string; handle: string }> {
  const hash = sha256(secret);
  const [r] = await ctx.sql<Ask[]>`select * from agent_connects where secret_hash = ${hash} and expires_at > now() and collected_at is null`;
  if (!r) throw gone();
  if (r.refused_at) throw new Problem(403, "connect_refused", "the request was turned down in the browser");
  if (!r.approved_by) return { state: "waiting" };
  const done = await tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true);
    const [ok] = await t`update agent_connects set collected_at = now() where id = ${r.id} and collected_at is null and expires_at > now() returning 1`;
    if (!ok) throw gone();
    // Judged now, not when it was approved: still that person's own agent, and neither of them suspended since.
    const agent = ownAgentOf(snap, r.approved_by!);
    const live = await t`select id from members where id = any(${[r.approved_by!, r.agent_id!]}) and disabled_at is null order by id for share`;
    if (agent?.id !== r.agent_id || live.length !== 2) throw conflict("own_agent_suspended", "the agent this machine was approved for is suspended or gone");
    const token = await mintSession(ctx, t, { memberId: agent.id, kind: "host", device, purpose: "connect" });
    await keepRun(t, r.approved_by!, agent.id, r.run!);
    return { state: "connected" as const, token, member_id: agent.id, handle: agent.handle };
  });
  ctx.wake("ready");
  return done;
}
