// Many fake wrappers for swarm tests (ADR 0017, plan step 0): agents enrolled as hosts, taking seat threads through
// real offers and claim tokens (authenticated as a run's CLI would be), heartbeating with usage, posting updates and
// board changes through the same server functions the routes call. The clock is the database's: tests move a claim's
// `started_at` or `ended_at` back to stand in for time passing.
import type { Actor } from "../src/domain/access.ts";
import { authenticate } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as w from "../src/server/work.ts";
import type { TestEnv } from "../src/testkit.ts";

const RUN = "  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n";
/** A channel whose threads agents work and people post in, with the exits the scenarios take. */
export const channel = (id: string, title: string, extra = "") => `schema: 1
id: ${id}
title: ${title}
process:
${RUN}  exits:
    done: { kind: settle }
    confirmed: { kind: settle }
    refuted: { kind: settle }
    give_up: { kind: fail, reason: { required: true } }
    handoff:
      kind: settle
      learning: optional
      create:
        - { id: next, channel: . }
access:
  grants:
    work: [kind:agent]
    post: [kind:human, kind:agent]
${extra}`;

export interface World {
  env: TestEnv;
  as: (handle: string) => Actor;
  id: (handle: string) => string;
  agents: string[];
}

/**
 * People bob and carol, `n` agents (agent1…), the huddle channel `room`, the seat channel `inc` (only agent8 works it),
 * `eng/database`, `vault` (agents only), `desk` (people only), `locked` (agent1 only, besides admins) and `talk` (no run).
 */
export async function world(env: TestEnv, n = 4, capacity = 10, managers: Record<string, string> = {}): Promise<World> {
  const files: Record<string, string> = {
    "people/members/bob.yaml": "id: mb_swbob\nname: Bob\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/carol.yaml": "id: mb_swcarol\nname: Carol\nkind: human\nrole: member\nteams: [people]\n",
    // Huddles live in #room (no agent works its threads); seats run in #inc.
    "channels/room/channel.yaml": `schema: 1\nid: ch_room\ntitle: Room\nprocess:\n${RUN}access:\n  grants:\n    post: [kind:human, kind:agent]\n`,
    // Only agent8 works #inc (no agent in a smaller world): every other agent's seat there runs only because it is staged
    // for it (ADR 0004).
    "channels/inc/channel.yaml": channel("ch_inc", "Incidents").replace("    work: [kind:agent]\n", n >= 8 ? "    work: [member:agent8]\n" : ""),
    // No process.run: only people work #talk, so no agent seat runs there.
    "channels/talk/channel.yaml": "schema: 1\nid: ch_talk\ntitle: Talk\naccess:\n  grants:\n    post: [kind:human, kind:agent]\n",
    "channels/eng/channel.yaml": channel("ch_eng", "Engineering"),
    "channels/eng/database/channel.yaml": channel("ch_engdb", "Database"),
    // Agents read and work #vault; people (bob, carol) do not, admins do.
    "channels/vault/channel.yaml": channel("ch_vault", "Vault").replace("    post: [kind:human, kind:agent]\n", "    read: [kind:agent]\n    post: [kind:agent]\n    reply: [kind:agent]\n"),
    // People read and post in #desk; agents do not.
    "channels/desk/channel.yaml": channel("ch_desk", "Desk").replace("    work: [kind:agent]\n    post: [kind:human, kind:agent]\n", "    read: [kind:human]\n    post: [kind:human]\n    reply: [kind:human]\n"),
    // Only agent1 works, reads and posts in #locked (and admins, as everywhere).
    "channels/locked/channel.yaml": channel("ch_locked", "Locked").replace("    work: [kind:agent]\n    post: [kind:human, kind:agent]\n", "    work: [member:agent1]\n    read: [member:agent1]\n    post: [member:agent1]\n    reply: [member:agent1]\n"),
    "channels/quiet/channel.yaml": `schema: 1\nid: ch_quiet\ntitle: Quiet\nprocess:\n${RUN}access:\n  restricted: true\n  grants:\n    work: [kind:agent]\n`,
  };
  const agents = Array.from({ length: n }, (_, i) => `agent${i + 1}`);
  // `managers`: an agent's manager (ADR 0004: who may run it besides admins), e.g. { agent5: "carol" }.
  for (const a of agents) files[`people/members/${a}.yaml`] = `id: mb_sw${a}\nname: ${a}\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n${managers[a] ? `manager: ${managers[a]}\n` : ""}`;
  const d = await createDraft(env.ctx, env.actor("ada").memberId, files, "swarm world");
  await mergeDraft(env.ctx, { memberId: env.actor("ada").memberId, sessionKind: "cli" }, d.id, d.version, d.diff_hash);
  const snap = await active(env.ctx);
  const as = (h: string): Actor => ({ memberId: snap.byHandle.get(h)!, sessionKind: "cli" });
  for (const a of agents) {
    await env.sql`insert into hosts (member_id, adverts) values (${as(a).memberId}, ${env.sql.json({
      workspaces: ["monorepo"], capacity, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
    } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
  }
  return { env, as, id: (h) => as(h).memberId, agents };
}

/** A run: its offer and the actor its claim token authenticates as (its trust included). */
export interface Run { agent: string; claimId: string; threadId: string; actor: Actor; prompt: string }

/** One offer for `agent`'s wrapper, claimed. Null when nothing is offered. */
export async function take(wd: World, agent: string, only: string | null = null): Promise<Run | null> {
  const o = await w.offer(wd.env.ctx, wd.id(agent), only);
  if (!o) return null;
  const actor = (await authenticate(wd.env.ctx, o.claim_token)).actor;
  await w.claim(wd.env.ctx, actor, o.thread.id);
  return { agent, claimId: o.claim_id, threadId: o.thread.id, actor: (await authenticate(wd.env.ctx, o.claim_token)).actor, prompt: o.prompt };
}

/** Every wrapper takes offers until none is left. */
export async function takeAll(wd: World): Promise<Run[]> {
  const runs: Run[] = [];
  for (let more = true; more;) {
    more = false;
    for (const a of wd.agents) {
      const r = await take(wd, a);
      if (r) {
        runs.push(r);
        more = true;
      }
    }
  }
  return runs;
}

/** Each claim's last delta number, as a wrapper keeps it. */
const seqs = new Map<string, number>();

/** One heartbeat for a run, with the weighted tokens it spent since the last, numbered as the wrapper does (`seq`: resend one). */
export async function beat(wd: World, r: Run, usage = 0, seq?: number) {
  const n = usage ? seq ?? (seqs.get(r.claimId) ?? 0) + 1 : 0;
  if (usage) seqs.set(r.claimId, Math.max(n, seqs.get(r.claimId) ?? 0));
  const hb = await w.heartbeat(wd.env.ctx, wd.id(r.agent), [{ claim_id: r.claimId, ...(usage ? { usage_delta: usage, usage_seq: n } : {}) }]);
  return hb.claims[0]!;
}

export const exit = (wd: World, r: Run, exit = "done", summary = "done") => w.exitThread(wd.env.ctx, r.actor, r.threadId, { exit, summary, ...(exit === "give_up" ? { reason: summary } : {}) });

export async function threadState(wd: World, id: string): Promise<string> {
  return (await w.getThread(wd.env.sql, id)).state;
}

export const fails = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e) => e as { code: string; message: string; status: number });
