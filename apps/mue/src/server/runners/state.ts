// What is known of a runner (ADR 0028): what its vendor last answered, its stop switch, and whether an agent can be reached
// through it. Read by the project page, `mue why` and Operations; written by the loop and the stop switch.
import type { Runner, Snapshot } from "../../domain/config.ts";
import { newId } from "../../domain/ids.ts";
import type { Budget } from "../../domain/runs.ts";
import type { Ctx } from "../context.ts";
import { tx, type Sql, type Tx } from "../db.ts";
import { emit } from "../events.ts";
import { wrapperOffline, type WrapperRow } from "../wrapper-online.ts";
import type { Advert } from "../work.ts";
import type { MachineState } from "./adapter.ts";
import { spentBy } from "./spend.ts";

/** Why a runner takes no wakes until something changes, mostly outside Mue. */
export type Blocked = "key_missing" | "key_refused" | "key_denied" | "no_credits" | Halted;
/** The blocks that are Mue's own, to hold a budget: its account still answers, so what runs there is stopped, where the others leave it waiting. */
export type Halted = "budget_spent" | "spend_hidden";
export const halted = (b: Blocked | null | undefined): b is Halted => b === "budget_spent" || b === "spend_hidden";

export interface RunnerRow {
  name: string;
  ok_at: Date | null;
  checked_at: Date | null;
  blocked: Blocked | null;
  /** The vendor's own words: for administrators. */
  error: string | null;
  retry_at: Date | null;
  notice_id: string | null;
  stopped_at: Date | null;
  stopped_by: string | null;
}

export async function runnerRow(q: Sql | Tx, name: string): Promise<RunnerRow | null> {
  const [r] = await q<RunnerRow[]>`select * from runners where name = ${name}`;
  return r ?? null;
}

/** How many leads are awake on a runner: what its `capacity` limits. */
export async function awakeOn(q: Sql | Tx, runner: string): Promise<number> {
  const [r] = await q<{ n: number }[]>`select count(*)::int n from claims c join hosts h on h.id = c.host_id where h.runner = ${runner} and c.kind = 'lead' and c.status <> 'ended'`;
  return r!.n;
}

/** What a runner offers, as a wrapper would say it; `capacity` is for work, as a wrapper's is. */
export const runnerAdvert = (r: Runner): Advert =>
  ({ runner: r.name, runs: r.runs.map((x) => ({ adapter: r.adapter, provider: "default", model: x.model, efforts: x.efforts, ...(x.modes ? { options: [{ id: "devin_mode", type: "select" as const, values: x.modes }] } : {}) })), workspaces: r.workspaces, capacity: r.work ? r.work.capacity ?? Number.MAX_SAFE_INTEGER : 0, scripts: false, runtime_mode: r.runtime_mode });

const VENDOR: Record<string, string> = { factory: "Factory", devin: "Devin" };
export const vendorName = (adapter: string): string => VENDOR[adapter] ?? adapter;
/** The variable that holds a runner's key on the agents' computers: a person pastes it into the vendor's secrets, or Mue gives each session its own (`sessionKeys`). */
export const KEY_VAR = "MUE_RUNNER_KEY";
/** Whether each session gets a key of its own from Mue, as a secret of that session alone, in place of the one a person pastes at the vendor for all of them. */
export const sessionKeys = (r: Runner): boolean => r.adapter === "devin";
/** What a vendor counts spend in, and a budget with it. */
const UNIT: Record<string, string> = { factory: "Factory credits", devin: "ACUs" };
export const unitOf = (adapter: string): string => UNIT[adapter] ?? "credits";
/** An amount for people: 1,234 of 5,000 Factory credits. */
export const amount = (spent: number, max: number | null, adapter: string): string => `${spent.toLocaleString("en-CA")}${max === null ? "" : ` of ${max.toLocaleString("en-CA")}`} ${unitOf(adapter)}`;

/** A runner's block, as a clause ("Factory refused the key"), and what lifts it. */
export function blockedText(adapter: string, blocked: Blocked): { why: string; fix: string } {
  const v = vendorName(adapter);
  switch (blocked) {
    case "key_missing": return { why: `the ${v} key is not set`, fix: "An administrator can set the key." };
    case "key_refused": return { why: `${v} refused the key`, fix: "An administrator can replace the key." };
    case "key_denied": return { why: `${v} does not let this key do that`, fix: `An administrator can check what the key may do in ${v}.` };
    case "no_credits": return { why: `the ${v} account has no credits left`, fix: `An administrator can add credits in ${v}. Mue tries again every half hour.` };
    case "budget_spent": return { why: "the runner's budget for this month is spent", fix: "It goes on next month (UTC), or once an administrator raises its max_budget." };
    case "spend_hidden": return { why: `${v} does not say what a session spends, so no budget can be held`, fix: `An administrator can let the ${v} organization show it, or take the budgets out.` };
  }
}

/**
 * Whether an agent can be reached: one judgement for a wrapper on somebody's machine and for a runner's computer.
 * `online`: a wake runs now; `resumable`: its computer is paused, and wakes with the next message; `provisioning`: its
 * computer is being made; `blocked`: stopped, or its account refuses; `offline`: not heard from; `gone`: its computer was
 * deleted, and `failed`: it did not start; the next wake makes another.
 */
export type Reach = "online" | "resumable" | "provisioning" | "blocked" | "offline" | "failed" | "gone";

/** `at`: what is known of the runner, for a runner's row; null for a wrapper of ours. */
export function reachability(h: WrapperRow | null | undefined, at: { row: Pick<RunnerRow, "blocked" | "stopped_at"> | null; machine: MachineState | null } | null, now = Date.now()): Reach {
  if (at && (at.row?.stopped_at || at.row?.blocked)) return "blocked";
  if (wrapperOffline(h, now) !== null) return "offline";
  if (!at?.machine || at.machine === "running") return "online";
  return at.machine === "paused" ? "resumable" : at.machine;
}

/** A lead's own computer, as last looked at; null when it has none yet. */
export async function machineState(q: Sql | Tx, runner: string, threadId: string): Promise<MachineState | null> {
  const [m] = await q<{ state: MachineState }[]>`select state from runner_machines where runner = ${runner} and thread_id = ${threadId}`;
  return m?.state ?? null;
}

/** The vendor answered: the runner is heard from now, and what blocked its key is over. Never set on anything else. */
export async function runnerOk(ctx: Ctx, r: Runner): Promise<void> {
  await tx(ctx.sql, async (t) => {
    const [was] = await t<RunnerRow[]>`select * from runners where name = ${r.name} for update`;
    // A check spends nothing, so it cannot tell that there are credits again: that block ends with its time. A budget's ends with `runnerUnblocked`.
    const holds = halted(was?.blocked) || (was?.blocked === "no_credits" && was.retry_at !== null && was.retry_at.getTime() > Date.now());
    await t`update runners set ok_at = now(), checked_at = now() ${holds ? t`` : t`, blocked = null, error = null, retry_at = null, notice_id = null`} where name = ${r.name}`;
    await t`update hosts set last_seen_at = now() where runner = ${r.name} and pruned_at is null`;
    if (!holds) await closeNotice(t, was?.notice_id ?? null);
    if (!holds && was?.blocked) await emit(t, { kind: "runner.unblocked", payload: { runner: r.name } });
  });
}

/** What blocked the runner for a budget is over, if that is still what blocks it. */
export async function runnerUnblocked(ctx: Ctx, r: Runner, blocked: Halted): Promise<void> {
  await tx(ctx.sql, async (t) => {
    const [was] = await t<RunnerRow[]>`select * from runners where name = ${r.name} for update`;
    if (was?.blocked !== blocked) return;
    await t`update runners set blocked = null, error = null, notice_id = null where name = ${r.name}`;
    await closeNotice(t, was.notice_id);
    await emit(t, { kind: "runner.unblocked", payload: { runner: r.name } });
  });
}

/** The runner takes no wakes until this is over: administrators are told once. */
export async function runnerBlocked(ctx: Ctx, r: Runner, blocked: Blocked, error: string | null): Promise<void> {
  await tx(ctx.sql, async (t) => {
    const [was] = await t<RunnerRow[]>`select * from runners where name = ${r.name} for update`;
    let notice = was?.notice_id ?? null;
    if (was?.blocked !== blocked) {
      await closeNotice(t, notice);
      notice = newId("qn");
      const { why, fix } = blockedText(r.adapter, blocked);
      await t`insert into questions (id, thread_id, blocking, to_kind, to_id, body, pattern)
              values (${notice}, null, false, 'role', 'admin', ${`Runner ${r.name} is blocked: ${why}. The leads${r.work ? " and the work" : ""} it runs wait until it is lifted, and ${r.work ? "nothing is lost" : "their messages are kept"}. ${fix}${error ? `\n\n${error}` : ""}`}, 'fyi')`;
      await emit(t, { kind: "detector.fired", payload: { detector: "runner_blocked", subject: r.name } });
      await emit(t, { kind: "runner.blocked", payload: { runner: r.name, reason: blocked } });
    }
    await t`update runners set blocked = ${blocked}, error = ${error}, checked_at = now(), notice_id = ${notice},
              retry_at = ${blocked === "no_credits" ? t`now() + interval '30 minutes'` : null} where name = ${r.name}`;
  });
}

/** Close a runner's notice, by no person: on every write that ends what it says. */
export async function closeNotice(t: Tx, id: string | null): Promise<void> {
  if (!id) return;
  const closed = await t`update questions set answered_at = now(), answered_via = 'closed' where id = ${id} and answered_at is null returning id`;
  if (closed.length) await emit(t, { kind: "ask.closed", payload: { question_id: id } });
}

export interface LeadRuntime {
  runner: string;
  reach: Reach;
  text: string | null;
  open: { label: string; url: string } | null;
  /** What it spent of its budget this month, `low` from `warn_at` on; null without a budget, or once it is spent, which the lead's problem says. */
  budget: { text: string; spent: number; max: number; unit: string; low: boolean } | null;
}

/** What the project page says of a lead that runs in the cloud, beside its wake: where it is, and its session at the vendor. */
export async function leadRuntime(q: Sql | Tx, snap: Snapshot, h: WrapperRow & { runner: string }, handle: string, threadId: string, leadId: string, budget: Budget | undefined): Promise<LeadRuntime> {
  const machine = await machineState(q, h.runner, threadId);
  const reach = reachability(h, { row: await runnerRow(q, h.runner), machine });
  const [s] = await q<{ ref: { url?: string } | null }[]>`
    select ref from runner_sessions where thread_id = ${threadId} and runner = ${h.runner} and ref is not null order by ended_at desc nulls first limit 1`;
  const text = reach === "resumable" ? `@${handle} is paused. It wakes in a few seconds when you write.`
    : reach === "provisioning" ? `@${handle}'s computer is being made. Your message waits for it.`
    : reach === "failed" ? `@${handle}'s computer did not start. Its next wake makes another.`
    : reach === "gone" ? `@${handle}'s computer was deleted. Your next message gets it a new one, where it reads this conversation again.` : null;
  const url = s?.ref?.url, adapter = snap.runners.get(h.runner)?.adapter ?? "";
  const spent = budget ? await spentBy(q, snap, threadId, leadId) : 0;
  return {
    runner: h.runner, reach, text, open: url ? { label: `Open in ${vendorName(adapter)}`, url } : null,
    budget: budget && spent < budget.max ? { text: `@${handle} has used ${amount(spent, budget.max, adapter)} this month.`, spent, max: budget.max, unit: unitOf(adapter), low: spent >= (budget.warn_at ?? budget.max) } : null,
  };
}
