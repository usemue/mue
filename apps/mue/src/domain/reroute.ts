// Channel reroutes (ADR 0023): one channel's work sent to other agents, on another run or prompt, until it is lifted.
// Pure: a reroute is a layer over a compiled snapshot, so everything that reads a channel reads it under its reroute.
import { Schema as S } from "effect";
import { AdapterKind, OpsSpec, type RunSpec } from "../schema/config.ts";
import { dirname, joinPath, type Channel, type Snapshot } from "./config.ts";
import { changedOptions, modelOf, optionsText, runFieldsKey, type RunOptions } from "./run-key.ts";
import { effectiveRun, readRun, SERVER_ADAPTERS, stepEnvironment } from "./runs.ts";

const opt = S.optionalKey;

/** `--option key=value` and `key=`, as a request sends them: a value sets one, null takes it off. */
export const OptionChangesSpec = S.Record(S.String, S.NullOr(S.Union([S.String, S.Number, S.Boolean])));

/** What a reroute may change: exits, schedules, policies, secrets and every grant but `work` stay the configuration's. */
export const RerouteFields = S.Struct({
  /** A whole run, as `mue override` names one; the channel's `options` stay only on its own model, a cloud runner's `environment` and `budget` while the adapter does; the step's own environment (ADR 0029) always. */
  run: opt(S.Struct({ adapter: AdapterKind, provider: opt(S.String), model: S.String, effort: opt(S.String), options: opt(S.Record(S.String, S.Unknown)) })),
  /** Changes to the options of the run it leaves (the channel's, or `run`'s): the others stay. */
  options: opt(OptionChangesSpec),
  /** Start from no options instead: `options` alone are the run's. */
  clear_options: opt(S.Boolean),
  workspace: opt(S.String),
  worktree: opt(S.Boolean),
  runtime_mode: opt(S.String),
  /** Who works here instead of the agents in `work` (member IDs once stored, handles as asked); its people stay. */
  agents: opt(S.Array(S.String)),
  /** Replaces `process.prompt`; the channel's policies still follow it. */
  prompt: opt(S.String),
  /** A note ahead of the channel's prompt. */
  prompt_add: opt(S.String),
  max_concurrent: opt(S.Number),
  runs_on: OpsSpec.fields.runs_on,
});
export type RerouteFields = typeof RerouteFields.Type;

export interface Reroute {
  id: string;
  /** The channel's ID. */
  channel: string;
  fields: StoredFields;
  reason: string;
  /** The member who set it. */
  by: string;
  /** The project whose lead set it, under a lead's limits; null: a channel admin did. */
  lead: string | null;
  at: string;
  until: string | null;
}

/**
 * The fields as stored. `options_on`: the model (`modelOf` a run key) that `options` and `clear_options` were judged for when
 * no `run` was named. They change a run on that model alone: an older pin's, or a later merge's, on another keeps its own.
 */
export type StoredFields = RerouteFields & { options_on?: string };

/** The fields that change what `process.run` says. */
const RUN_FIELDS = ["run", "options", "clear_options", "workspace", "worktree", "runtime_mode"] as const;
export const reroutesRun = (f: RerouteFields): boolean => RUN_FIELDS.some((k) => f[k] !== undefined);

/** Whether its option changes reach a run of this key: they go with the run it names, or with the model they were judged for. */
const reroutesOptions = (f: StoredFields, key: string): boolean => (!!f.options || !!f.clear_options) && (!!f.run || f.options_on === modelOf(key));

/** Whether it chooses what a channel's run of this key is: the run itself, or its options. */
export const reroutesChoice = (f: StoredFields, key: string): boolean => !!f.run || reroutesOptions(f, key);

const specKey = (run: RunSpec): string => runFieldsKey({ adapter: run.adapter ?? "t3code", model: run.model, ...(run.provider === undefined ? {} : { provider: run.provider }) });

/** `f` with the model its option changes are for: `run`'s, where it names no run of its own. */
export const onModel = (f: RerouteFields, run: RunSpec): StoredFields => ((f.options || f.clear_options) && !f.run ? { ...f, options_on: modelOf(specKey(run)) } : f);

/** Whether option changes, for the model in `options_on`, are all it is. */
export const optionsAlone = (f: StoredFields): boolean => Object.keys(f).every((k) => k === "options" || k === "clear_options" || k === "options_on");

/** Whether all it changes is the options of another model than `run`'s. */
export const spentOn = (f: StoredFields, run: RunSpec): boolean => optionsAlone(f) && !reroutesOptions(f, specKey(run));

/** A prompt's bytes, as `renderPrompt` counts them against the budget. */
export const PROMPT_BUDGET = 4096;
const bytes = (s: string): number => new TextEncoder().encode(s).length;

/** `run` under the reroute's fields, as a file would write it. */
export function reroutedRun(run: RunSpec, f: StoredFields): RunSpec {
  const { workspace, worktree, runtime_mode, options, environment, budget, ...what } = run;
  const same = !f.run || f.run.adapter === (run.adapter ?? "t3code");
  const { options: own, ...chosen } = f.run ?? { ...what, options: undefined };
  const left = own ?? (same && (!f.run || (f.run.provider === run.provider && f.run.model === run.model)) ? options : undefined);
  const now = reroutesOptions(f, specKey(run)) ? changedOptions((left ?? {}) as RunOptions, f.options, f.clear_options) : left ?? {};
  return {
    ...chosen,
    ...(Object.keys(now).length ? { options: now } : {}),
    ...((same || !SERVER_ADAPTERS.includes(run.adapter ?? "t3code")) && environment !== undefined ? { environment } : {}),
    ...(same && budget !== undefined ? { budget } : {}),
    workspace: f.workspace ?? workspace,
    ...(f.worktree !== undefined ? { worktree: f.worktree } : worktree !== undefined ? { worktree } : {}),
    ...(f.runtime_mode !== undefined ? { runtime_mode: f.runtime_mode } : runtime_mode !== undefined ? { runtime_mode } : {}),
  };
}

/** `ch` of revision `snap`, as configured, under `f`. What does not fit it (a run or a prompt where no agent run is) changes nothing. */
export function rerouteChannel(snap: Snapshot, ch: Channel, f: StoredFields): Channel {
  const spec = ch.process.run && reroutesRun(f) ? reroutedRun(ch.process.run, f) : ch.process.run;
  const read = spec && spec !== ch.process.run ? readRun(spec).run : ch.run;
  // The step's own environment stays its own on another adapter, so an override back finds it.
  const run = read && stepEnvironment(ch.run) !== undefined ? { ...read, environment_fixed: true as const, ...(ch.run!.prepares ? { prepares: true as const } : {}) } : read;
  let prompt = ch.prompt;
  if (ch.process.run && f.prompt !== undefined) {
    const policies = (ch.process.policy ?? []).map((p) => snap.files[joinPath(dirname(ch.file), p)] ?? "");
    prompt = [f.prompt, ...policies].join("\n\n").trim();
  }
  // First, so what the budget cuts is never the note.
  if (ch.process.run && f.prompt_add !== undefined) prompt = `${f.prompt_add.trim()}\n\n${prompt}`.trim();
  // The budget grows by what the prompt grew: a policy at its end that was shown still is.
  const grown = bytes(prompt) - bytes(ch.prompt);
  return {
    ...ch,
    process: { ...ch.process, ...(spec ? { run: spec } : {}), ...(grown > 0 ? { prompt_budget: (ch.process.prompt_budget ?? PROMPT_BUDGET) + grown } : {}) },
    prompt,
    run,
    ...(run ? { runKey: effectiveRun(run).key, runWorkspace: run.workspace } : {}),
    ops: { ...ch.ops, ...(f.max_concurrent !== undefined ? { max_concurrent: f.max_concurrent } : {}), ...(f.runs_on ? { runs_on: f.runs_on } : {}) },
    ...(f.agents ? { workAgents: f.agents } : {}),
  };
}

/** `snap` as configured, without its reroutes: what a configuration change is worked out from, and never saves one. */
export const configOf = (snap: Snapshot): Snapshot => snap.base ?? snap;

/** `snap` with every rerouted channel read under its reroute; without any, the revision itself. */
export function overlay(snap: Snapshot, reroutes: ReadonlyMap<string, Reroute>): Snapshot {
  const base = configOf(snap);
  if (!reroutes.size) return base;
  const channels = new Map(base.channels);
  for (const r of reroutes.values()) {
    const ch = channels.get(r.channel);
    if (ch) channels.set(ch.id, rerouteChannel(base, ch, r.fields));
  }
  return { ...base, channels, reroutes, base };
}

/** `snap` with `r` (null: none) on this channel in place of the reroute it has now; the other channels keep theirs. */
export function withReroute(snap: Snapshot, channelId: string, r: Reroute | null): Snapshot {
  const now = snap.reroutes?.get(channelId);
  if (now?.id === r?.id) return snap;
  const all = new Map(snap.reroutes);
  if (r) all.set(channelId, r);
  else all.delete(channelId);
  return overlay(snap, all);
}

export interface RerouteChange { field: string; from: string; to: string }

/** What a reroute changes on a channel, in words: `was` as configured, `now` under it. `at` names a member. */
export function rerouteChanges(was: Channel, now: Channel, f: RerouteFields, agentsWere: string[], at: (id: string) => string): RerouteChange[] {
  const out: RerouteChange[] = [];
  const add = (field: string, from: string | undefined, to: string | undefined) => {
    if (from !== to) out.push({ field, from: from ?? "none", to: to ?? "none" });
  };
  add("run", was.runKey ?? undefined, now.runKey ?? undefined);
  add("workspace", was.runWorkspace, now.runWorkspace);
  add("worktree", was.run?.worktree ? "yes" : "no", now.run?.worktree ? "yes" : "no");
  add("runtime_mode", was.run?.runtime_mode ?? "the wrapper's", now.run?.runtime_mode ?? "the wrapper's");
  add("options", optionsText(was.run?.options ?? {}), optionsText(now.run?.options ?? {}));
  if (f.agents) add("agents", list(agentsWere.map(at)), list(f.agents.map(at)));
  if (f.prompt !== undefined && now.prompt !== was.prompt) out.push({ field: "prompt", from: "the channel's", to: "another prompt" });
  if (f.prompt_add !== undefined && now.prompt !== was.prompt) out.push({ field: "prompt", from: "the channel's", to: "the channel's, after a note" });
  add("max_concurrent", String(was.ops.max_concurrent ?? "no limit"), String(now.ops.max_concurrent ?? "no limit"));
  add("runs_on", was.ops.runs_on ?? "pool", now.ops.runs_on ?? "pool");
  return out;
}
const list = (names: string[]): string => [...names].sort().map((n) => `@${n}`).join(", ") || "nobody";
