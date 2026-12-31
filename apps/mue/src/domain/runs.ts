// Runs (ADR 0023): the adapter that starts one, the provider, model and effort it uses, and the key an offer matches on.
import { Schema as S } from "effect";
import { type AdapterKind, decode, LeadRunSpec, type ProcessSpec, type RunSpec } from "../schema/config.ts";
import { runKey, type RunOptions } from "./run-key.ts";

export { runKey };

interface AdapterDef {
  /** Who starts its runs: a wrapper on somebody's machine, or this server itself (ADR 0028). Null: not built, and configuration naming it is refused. */
  home: "wrapper" | "server" | null;
  /** `named`: the run says which of its providers; `single`: it has one, which the run leaves out and the key calls `default`. */
  provider: "named" | "single";
  /** Its only model, where its vendor has none to choose. */
  model?: string;
  /** `process.run.options`, decoded by the adapter's own schema. */
  options: S.Codec<RunOptions, unknown>;
}

/** Devin (ADR 0028) has no models and no efforts: a run says `model: devin`, and which of these modes as `options.devin_mode`. */
export const DEVIN_MODEL = "devin";
export const DEVIN_MODES = ["normal", "fast", "fusion", "lite", "ultra", "fast-ultra", "swe-2-medium", "swe-2-high", "swe-2-max"] as const;

/** An adapter that takes no options. */
const NO_OPTIONS = S.Record(S.String, S.Never.annotate({ message: "not an option of this adapter" }));

/**
 * What T3 Code's models take beside the effort (`fastMode`, `serviceTier`, …). Which ones, and their values, is each
 * wrapper's to say (`optionProblem`): it differs by model, and changes with T3.
 */
const MODEL_OPTIONS = S.Record(S.String, S.Union([S.String, S.Number, S.Boolean])).check(S.makeFilter((o) => {
  const bad = Object.entries(o).find(([k, v]) => !k.trim() || (typeof v === "string" && !v.trim()) || (typeof v === "number" && !Number.isFinite(v)));
  return !bad || (bad[0].trim() ? `${bad[0]} has no value` : "an option needs a name");
}));

/** What Devin takes; which of the modes its runner offers is `modes` in `ops/runners.yaml`. */
const DEVIN_OPTIONS = S.Struct({ devin_mode: S.optionalKey(S.Literals(DEVIN_MODES)) });

const ADAPTERS: Record<AdapterKind, AdapterDef> = {
  t3code: { home: "wrapper", provider: "named", options: MODEL_OPTIONS },
  "claude-code": { home: null, provider: "single", options: NO_OPTIONS },
  antigravity: { home: null, provider: "single", options: NO_OPTIONS },
  factory: { home: "server", provider: "single", options: NO_OPTIONS },
  devin: { home: "server", provider: "single", model: DEVIN_MODEL, options: DEVIN_OPTIONS },
};

const homed = (...homes: AdapterDef["home"][]) => (Object.keys(ADAPTERS) as AdapterKind[]).filter((k) => homes.includes(ADAPTERS[k].home));
/** The adapters configuration may name. */
export const BUILT_ADAPTERS = homed("wrapper", "server");
/** The adapters a wrapper may advertise runs on, as `host.hello` lists them. */
export const WRAPPER_ADAPTERS = homed("wrapper");
/** The adapters this server drives itself, on an account in `ops/runners.yaml` (ADR 0028). */
export const SERVER_ADAPTERS = homed("server");
/** Whether a run key names an adapter this server drives itself. */
export const serverRun = (key: string | null): boolean => SERVER_ADAPTERS.some((a) => key?.startsWith(`${a}/`));

/** A channel's `process.run`, decoded: every key it leaves out filled in. */
export interface Run {
  adapter: AdapterKind;
  provider: string;
  model: string;
  effort: string;
  workspace: string;
  worktree: boolean;
  runtime_mode?: string;
  options: RunOptions;
  /** What is installed on its machine: an environment (ADR 0029), or on a cloud runner's own run a name in `ops/runners.yaml`; absent: any, or the runner's own. */
  environment?: string;
  /** The channel's run is a wrapper's, so `environment` is the step's own: it stays whichever adapter a layer above names. */
  environment_fixed?: true;
  /** That environment has a `prepare.sh`, in the revision this run was read from (`compile`): it runs before each claim. */
  prepares?: true;
  budget?: Budget;
}

/** What each lead of a channel may spend in a calendar month (UTC), or a work claim there in all: told at `warn_at`, stopped at `max`. */
export interface Budget { readonly max: number; readonly warn_at?: number }

/** Whether `n` can be an amount to spend: a whole number, as a vendor's own limit is. */
export const wholeAmount = (n: number): boolean => Number.isSafeInteger(n) && n > 0;

/**
 * A `process.run` as the compiler reads it, with what is wrong with it. One that names no adapter is from before runs
 * did: T3 Code's, read exactly as it was then (the compiler refuses it in new configuration).
 */
export function readRun(spec: RunSpec, at = "process.run"): { run: Run; problems: string[] } {
  const problems: string[] = [];
  const adapter = spec.adapter ?? "t3code";
  const def = ADAPTERS[adapter];
  if (!def.home) problems.push(`${at}.adapter: ${adapter} is not available on this server yet (available: ${BUILT_ADAPTERS.join(", ")})`);
  if (def.provider === "named" && spec.provider === undefined) problems.push(`${at}.provider is required for adapter ${adapter}`);
  if (def.provider === "single" && spec.provider !== undefined) problems.push(`${at}.provider: adapter ${adapter} has a single provider, so leave it out`);
  if (def.model !== undefined && spec.model !== def.model) problems.push(`${at}.model: adapter ${adapter} has no models to choose from, so write model: ${def.model}`);
  if (def.model !== undefined && (spec.effort ?? "default") !== "default") problems.push(`${at}.effort: adapter ${adapter} has none, so leave it out`);
  if (spec.adapter !== undefined) {
    for (const k of ["provider", "model", "workspace"] as const) {
      if (spec[k] === "any") problems.push(`${at}.${k}: name one; 'any' is not a ${k}`);
    }
    // Either would read as another adapter's prefix, or as the end of the provider, in the run key.
    if (spec.provider !== undefined && /[/:]/.test(spec.provider)) problems.push(`${at}.provider '${spec.provider}' may not hold '/' or ':'`);
  }
  let options: Run["options"] = {};
  try {
    options = decode(def.options, spec.options ?? {});
  } catch (e) {
    problems.push(`${at}.options for adapter ${adapter}: ${(e as Error).message}`);
  }
  const b = spec.budget;
  if (b) {
    if (def.home !== "server") problems.push(`${at}.budget: Mue counts what a run spends on a cloud runner only (${SERVER_ADAPTERS.join(", ")}), so for adapter ${adapter} leave it out`);
    if (!wholeAmount(b.max)) problems.push(`${at}.budget.max is a whole number above 0`);
    if (b.warn_at !== undefined && !(wholeAmount(b.warn_at) && b.warn_at < b.max)) problems.push(`${at}.budget.warn_at is a whole number above 0 and below max`);
  }
  return {
    run: {
      adapter, provider: def.provider === "single" ? "default" : spec.provider ?? "", model: spec.model, effort: spec.effort ?? "default",
      workspace: spec.workspace, worktree: spec.worktree ?? false, ...(spec.runtime_mode ? { runtime_mode: spec.runtime_mode } : {}), options, ...(spec.environment !== undefined ? { environment: spec.environment, ...(def.home === "server" ? {} : { environment_fixed: true as const }) } : {}), ...(b ? { budget: b } : {}),
    },
    problems,
  };
}

/** The environment (ADR 0029) this run's step needs, whoever runs it; not a cloud runner's own name for what its computers are made from. */
export const stepEnvironment = (run: Run | null | undefined): string | undefined => (run?.environment_fixed ? run.environment : undefined);

/** Options as asked for a run of this adapter, by the rules `process.run.options` follows; throws what is wrong with them. */
export const readOptions = (adapter: AdapterKind, value: unknown): RunOptions => decode(ADAPTERS[adapter].options, value);

/** What names a run whole: everything its key says, and its options where it has its own. */
export type RunChoice = Pick<Run, "adapter" | "provider" | "model" | "effort"> & { options?: RunOptions };

/** A lead's whole run, decoded (`LeadRunSpec`), as a project's row stores it. */
export interface LeadRun extends RunChoice { workspace?: string }

/** A project's `lead_run` or a lead template's `run` (`at`), decoded, by the rules `process.run` follows; throws what is wrong with it. */
export function readLeadRun(value: unknown, at: string): LeadRun {
  let spec: LeadRunSpec;
  try {
    spec = decode(LeadRunSpec, value);
  } catch (e) {
    throw new Error(`${at}: ${(e as Error).message.replace(/^SchemaError\(|\)$/g, "")}`);
  }
  // `workspace` may be left out here (the lead channel's), so its absence is no problem of readRun's.
  const { run: { adapter, provider, model, effort }, problems } = readRun({ ...spec, workspace: spec.workspace ?? "" }, at);
  if (problems.length) throw new Error(problems.join("; "));
  return { adapter, provider, model, effort, ...(spec.workspace ? { workspace: spec.workspace } : {}) };
}

/** The layers that choose a run, the strongest first (ADR 0023); `own_agent` is what a person chose for their own agent (ADR 0027), `reroute` the channel's reroute, `channel` its `process.run` itself. */
export type RunLayerName = "thread" | "lineage" | "own_agent" | "project" | "template" | "reroute" | "channel";

/** Whether two leads' runs are the same: the run and the workspace it names. */
export const sameLeadRun = (a: LeadRun | null | undefined, b: LeadRun | null | undefined): boolean =>
  (a ? `${runKey(a)} ${a.workspace ?? ""}` : "") === (b ? `${runKey(b)} ${b.workspace ?? ""}` : "");

/** What a layer above the channel says about the run: a whole one, or its own model, effort or both on the provider beneath it. */
export interface RunLayer { name: RunLayerName; run?: LeadRun | null | undefined; model?: string | null | undefined; effort?: string | null | undefined }

/** `layer`: the strongest one that said anything. */
export interface EffectiveRun extends Run { key: string; layer: RunLayerName }

/**
 * The run that is used, for work and for leads alike (ADR 0023): the channel's `run`, under `layers`, the strongest
 * first. A whole run stands on its own: nothing beneath it is read but what it cannot say (worktree, runtime_mode, a
 * workspace it leaves out, an environment of the channel's step, and a cloud runner's `environment` and `budget` while the adapter stays the same). An effort goes with the model
 * beside it: another model without an effort of its own takes its default. So do the channel's `options`: they hold on
 * the channel's own model only, where the layer names none.
 */
export function effectiveRun(run: Run, layers: readonly RunLayer[] = []): EffectiveRun {
  const cut = layers.findIndex((l) => l.run);
  const whole = cut < 0 ? null : layers[cut]!.run!;
  const over = cut < 0 ? layers : layers.slice(0, cut);
  const { budget, environment, ...unlimited } = run;
  const base: Run = !whole ? run : whole.adapter === run.adapter ? { ...run, ...whole } : { ...unlimited, ...(environment !== undefined && run.environment_fixed ? { environment } : {}), ...whole };
  const model = over.find((l) => l.model != null)?.model ?? base.model;
  const effort = over.find((l) => l.effort != null)?.effort ?? (model === base.model ? base.effort : "default");
  const own = base.adapter === run.adapter && base.provider === run.provider && base.model === run.model;
  const options = model !== base.model ? {} : whole?.options ?? (own ? run.options : {});
  const r = { ...base, model, effort, options };
  return { ...r, key: runKey(r), layer: layers.find((l) => l.run || l.model != null || l.effort != null)?.name ?? "channel" };
}

/**
 * A process as it is hashed (its ID, a step's fingerprint): without `adapter: t3code`, which only says what a run meant
 * before it had to be named. So naming it changes no hash, and a conversation continues across the change.
 */
export function hashedProcess(p: ProcessSpec): ProcessSpec {
  if (p.run?.adapter !== "t3code") return p;
  const { adapter: _, ...run } = p.run;
  return { ...p, run };
}
