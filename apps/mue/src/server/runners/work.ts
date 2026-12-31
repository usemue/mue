// Channel work on a cloud runner (ADR 0028), as the offer, `mue why`, overrides and the loop judge it: which steps never go
// there, and what one claim may spend.
import type { Channel, Runner, Snapshot } from "../../domain/config.ts";
import { stepEnvironment, type Budget } from "../../domain/runs.ts";
import type { Sql, Tx } from "../db.ts";
import { sensitiveLead } from "../leadlane.ts";
import { threadRun, type RunOverride } from "../override.ts";
import { WRAPPER_GONE_MS } from "../wrapper-online.ts";
import { runnerRow, amount, blockedText, halted, type Halted } from "./state.ts";

/** Why this runner takes no work at all, or null. */
export const takesNoWork = (r: Runner): string | null => (r.work ? null : `runner ${r.name} runs project leads only (work: in ops/runners.yaml)`);

/** Why a run that asks for this access never goes to this runner, or null: a vendor without access levels would give it more. One that asks for more than the runner's is the caller's to see (`runtimeAboveCap`). */
export const accessRefused = (r: Runner, asked: string | undefined): string | null =>
  (r.adapter === "devin" && asked !== undefined && asked !== r.runtime_mode ? `it asks for runtime_mode ${asked}, and Devin gives every session ${r.runtime_mode}, so runner ${r.name} does not take it` : null);

/** Why a step never goes to this runner, or null: `ch` its channel as it is now, `pch` as the thread is pinned to it. */
export function stepRefused(r: Runner, ch: Channel, pch: Channel | undefined): string | null {
  if (ch.sensitive || pch?.sensitive) return `nothing of a sensitive channel is sent to a cloud account, so runner ${r.name} does not take it`;
  const secrets = pch?.process.secrets ?? [];
  if (secrets.length) return `the step asks for secrets of Mue's (${secrets.join(", ")}), which are never sent to a cloud account, so runner ${r.name} does not take it`;
  // Another cloud adapter's environment does not follow a thread here; the step's own does (`effectiveRun`).
  const env = stepEnvironment(pch?.run) ?? (pch?.run?.adapter === r.adapter ? pch.run.environment : undefined);
  if (env !== undefined && !Object.hasOwn(r.environments, env)) return `runner ${r.name} has no environment ${env}; it has ${Object.keys(r.environments).join(", ") || "none"}`;
  return accessRefused(r, pch?.run?.runtime_mode);
}

/**
 * What one claim of a thread may spend on this runner, or null: no limit. The lower of the runner's own and the channel's as it is
 * now, so that a person can raise either for work already pinned. A run from another adapter has none of its channel's.
 */
export function claimBudget(snap: Snapshot, r: Runner, th: { channel_id: string; run_override: RunOverride | null }): Budget | null {
  const run = snap.channels.get(th.channel_id)?.run;
  const own = run && run.adapter === r.adapter ? threadRun(run, th).budget : undefined;
  const max = Math.min(own?.max ?? Infinity, r.work?.max ?? Infinity);
  if (max === Infinity) return null;
  return { max, ...(own?.warn_at !== undefined && own.warn_at < max ? { warn_at: own.warn_at } : {}) };
}

export interface WorkSpend { runner: string; thread_id: string; spend: string | null; wake_spend: string }
/** What its claim has spent so far of what a session did. */
export const claimSpent = (s: Pick<WorkSpend, "spend" | "wake_spend">): number => Number(s.spend ?? 0) - Number(s.wake_spend);

/** The budget of a session's claim, or null: none. */
export async function sessionBudget(q: Sql | Tx, snap: Snapshot, r: Runner, threadId: string): Promise<Budget | null> {
  const [th] = await q<{ channel_id: string; run_override: RunOverride | null }[]>`select channel_id, run_override from threads where id = ${threadId}`;
  return th ? claimBudget(snap, r, th) : null;
}

/**
 * Why a work claim may spend nothing more, or null. `hold`: it used up its own budget, so its thread waits for a person, since
 * the next claim would begin again at nothing; else its runner did, and it waits for that like all the others.
 */
export async function workStop(q: Sql | Tx, snap: Snapshot, s: WorkSpend): Promise<{ reason: Halted; why: string; hold: boolean } | null> {
  const r = snap.runners.get(s.runner), row = await runnerRow(q, s.runner);
  if (halted(row?.blocked)) return { reason: row.blocked, why: blockedText(r?.adapter ?? "", row.blocked).why, hold: false };
  const b = r ? await sessionBudget(q, snap, r, s.thread_id) : null, spent = claimSpent(s);
  return b && spent >= b.max ? { reason: "budget_spent", why: `it used up its budget: ${amount(spent, b.max, r!.adapter)}`, hold: true } : null;
}

/** Why a runner does not take a ready thread for this agent now, for `mue why`, or null: what it never takes, then what it waits for. */
export async function runnerWaits(q: Sql | Tx, snap: Snapshot, runner: string, agentId: string, ch: Channel, pch: Channel | undefined, th: { id: string; run_for: string | null; run_mode: string | null }): Promise<string | null> {
  const r = snap.runners.get(runner);
  if (!r) return `runner ${runner} is no longer configured`;
  const never = takesNoWork(r) ?? stepRefused(r, ch, pch);
  if (never) return never;
  if (await sensitiveLead(q, snap, agentId)) return `the agent leads in a sensitive channel, and nothing from one is sent to a cloud account, so runner ${runner} takes no work for it`;
  if ((await q`select 1 from swarm_threads where thread_id = ${th.id}`).length) return `it is a swarm's, whose limit counts tokens, and a cloud account does not tell those, so runner ${runner} does not take it`;
  const row = await runnerRow(q, runner);
  if (row?.stopped_at) return `runner ${runner} is stopped (mue runner-start ${runner})`;
  if (row?.blocked) {
    const { why, fix } = blockedText(r.adapter, row.blocked);
    return `runner ${runner} is blocked: ${why}. ${fix}`;
  }
  if (!row?.ok_at || Date.now() - row.ok_at.getTime() > WRAPPER_GONE_MS) return `runner ${runner} has had no answer from its vendor for some minutes`;
  // A run staged *now* starts at capacity too, as on a wrapper.
  if (r.work!.capacity !== null && !(th.run_for && th.run_mode === "now") && await workingOn(q, runner) >= r.work!.capacity) return `runner ${runner} is at capacity (work.capacity ${r.work!.capacity}): it starts when a claim there ends`;
  return null;
}

/** How many work claims a runner runs: what its `work.capacity` limits. */
export async function workingOn(q: Sql | Tx, runner: string): Promise<number> {
  const [n] = await q<{ n: number }[]>`select count(*)::int n from claims c join hosts h on h.id = c.host_id where h.runner = ${runner} and c.kind = 'agent' and c.status <> 'ended'`;
  return n!.n;
}
