// Provenance: feature-flag bucketing ported with attribution from the MIT-licensed posthog-js monorepo as published in
// posthog-node 6.8.4 / @posthog/core 1.72.0 (Copyright PostHog, MIT; the notice is in THIRD_PARTY_NOTICES.md at the
// repository root): `getFeatureFlagHash`, `getFeatureFlagVariant` and `getFeatureFlagVariantLookupTable` (@posthog/core
// src/featureFlagLocalEvaluation.ts), and the rollout edge and group order of
// `FeatureFlagsPoller.isConditionMatch` / `matchFeatureFlagProperties` (posthog-node
// src/extensions/feature-flags/feature-flags.ts), plus the `exact` / `is_set` semantics of `matchFeatureFlagProperty`
// with `property_matching_version: 2`. The same algorithm is in posthog-foss (MIT). The definitions route paths and
// their Bearer auth are read from posthog-node 6.8.4 (`/flags/definitions`) and 4.18.0 (`/api/feature_flag/
// local_evaluation`); the `/flags?v=2` answer from @posthog/core's `PostHogV2FlagsResponse` / `FeatureFlagDetail`. The
// targeting model (targets, crude conditions, environment overrides, guard) is Mue's own (plan P2 "Flag"). Written for
// Mue; no FSL (Sentry server, Relay, sentry-cli) or PolyForm (Bugsink) source was consulted (A12). Web APIs only.
import { safeText } from "./normalize.ts";

export interface FlagVariant { key: string; rollout: number }
export interface FlagCondition { property: string; op: "exact" | "is_set"; value?: string | number | boolean | (string | number | boolean)[] }
/** The canary guard: past `issue_events` new-issue error events with this flag on, inside the window, a rollback is proposed (never made). */
export interface FlagGuard { issue_events: number; window_minutes: number }
export interface FlagDef {
  key: string;
  enabled: boolean;
  /** Percent of distinct ids that get the flag, 0–100 (decimals allowed, as PostHog's `rollout_percentage`). */
  rollout: number;
  /** Rollouts sum to 100. Empty: a boolean flag. */
  variants: FlagVariant[];
  /** `distinct_id`s that always get the flag (case-insensitively, as PostHog's `exact` on `distinct_id`). */
  targets: string[];
  /** All must match (AND). */
  conditions: FlagCondition[];
  environments: Record<string, { enabled?: boolean; rollout?: number }>;
  payload: unknown;
  version: number;
  description?: string;
  guard?: FlagGuard;
}
export interface FlagContext { distinct_id: string; person_properties?: Record<string, unknown>; environment?: string | null }
export type FlagReason = "disabled" | "target" | "rollout" | "out_of_rollout" | "condition_mismatch" | "unsupported";
export interface FlagResult { key: string; value: boolean | string; reason: FlagReason; payload?: unknown; version: number }

export const MAX_FLAGS_PER_PROJECT = 200;
export const MAX_TARGETS = 1000;
export const MAX_PAYLOAD_BYTES = 4096;
export const MAX_CONDITIONS = 50;
export const MAX_VARIANTS = 20;
export const MAX_ENVIRONMENTS = 20;
// Never starting with `-`: a key, variant or environment is an argument of the commands Mue prints (`mue flags set <key>
// … --env <env>:off`, the guard's rollback), where a leading `-` would read as an option (F2, P2-40).
const KEY = /^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,199}$/;
const ENV_KEY = /^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,63}$/;
const OPS: ReadonlySet<string> = new Set(["exact", "is_set"]);

export class FlagError extends Error {
  readonly code = "invalid_flag";
}

// PostHog's scale. As a double it rounds to 2^60, exactly as in posthog-node, so `hash` stays bit-for-bit its value
// (an all-`f` prefix gives exactly 1.0; the 15 hex digits lose precision past 2^53 the same way on both sides).
const LONG_SCALE = 0xfffffffffffffff;
const enc = new TextEncoder();

/**
 * PostHog's bucket of a distinct id: `int(sha1("<key>.<distinct_id><salt>")[:15], 16) / 0xFFFFFFFFFFFFFFF`, in [0, 1].
 * `salt` is `""` for the rollout and `"variant"` for the variant pick. The id is hashed as given (UTF-8; a lone
 * surrogate encodes as U+FFFD, as posthog-node's `TextEncoder` does), never cleaned first: cleaning would move ids.
 */
export async function hash(key: string, distinctId: string, salt = ""): Promise<number> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-1", enc.encode(`${key}.${distinctId}${salt}`)));
  let hex = "";
  for (let i = 0; i < 8; i++) hex += d[i]!.toString(16).padStart(2, "0");
  return parseInt(hex.slice(0, 15), 16) / LONG_SCALE;
}

/** The variant whose cumulative range `[min, max)` holds the variant bucket (posthog-node's lookup table), if any. */
async function variantOf(def: FlagDef, distinctId: string): Promise<string | undefined> {
  const h = await hash(def.key, distinctId, "variant");
  let min = 0;
  for (const v of def.variants) {
    const max = min + v.rollout / 100.0;
    if (h >= min && h < max) return v.key;
    min = max;
  }
  return undefined;
}

/** `enabled` / `rollout` after the environment's override. */
export function effective(def: Pick<FlagDef, "enabled" | "rollout" | "environments">, environment: string | null | undefined): { enabled: boolean; rollout: number } {
  const o = environment != null && Object.hasOwn(def.environments, environment) ? def.environments[environment] : undefined;
  return { enabled: o?.enabled ?? def.enabled, rollout: o?.rollout ?? def.rollout };
}

/** A scalar as posthog-node's `exactMatchString` spells it (strings as they are, JSON for the rest); null for composites. */
function exactString(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "true" : "false";
  if (v === null) return "null";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : null;
  return null;
}

/**
 * One condition. `exact` compares case-insensitively and an array value is any-of, as posthog-node with
 * `property_matching_version: 2`; `is_set` is "present and not null". A missing property never matches: posthog-node
 * calls that inconclusive and asks the server, and we are the server.
 */
function conditionMatches(c: FlagCondition, props: Record<string, unknown>): boolean {
  if (!Object.hasOwn(props, c.property)) return false;
  const actual = props[c.property];
  if (c.op === "is_set") return actual !== null && actual !== undefined;
  const a = exactString(actual);
  if (a === null) return false;
  const al = a.toLowerCase();
  const want = Array.isArray(c.value) ? c.value : [c.value];
  return want.some((w) => exactString(w)?.toLowerCase() === al);
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Flags as `{key: value}` from either shape a client sends (an array of `{flag, result}`, or a `{flag: value}` object):
 * at most 50, keys ≤ 200 characters, values a boolean or a short string. The one reader of a client's
 * flags: the gate strips defined flags from what it reads, and Mue stores what it reads, so neither sees another shape.
 */
export function cleanFlags(v: unknown): Record<string, boolean | string> | null {
  const out: Record<string, boolean | string> = {};
  let n = 0;
  const put = (k: unknown, x: unknown) => {
    if (n >= 50 || typeof k !== "string" || !k) return;
    const key = safeText(k, 200);
    if (typeof x === "boolean") out[key] = x;
    else if (typeof x === "string") out[key] = safeText(x, 200);
    else return;
    n++;
  };
  if (Array.isArray(v)) for (const f of v) if (isObj(f)) put(f["flag"], f["result"]);
  if (isObj(v)) for (const [k, x] of Object.entries(v)) put(k, x);
  return n ? out : null;
}

/**
 * Evaluate one flag. Order: environment override; disabled → false; a target → on; an unknown operator → false
 * (`unsupported`); every condition must match; then the rollout bucket, on when `hash <= rollout / 100` (posthog-node
 * excludes on `hash > rollout / 100`). On is the variant (`true` when the variant bucket falls in no range, as
 * posthog-node) or `true` for a boolean flag.
 */
export async function evaluate(def: FlagDef, ctx: FlagContext): Promise<FlagResult> {
  const { enabled, rollout } = effective(def, ctx.environment);
  const base = { key: def.key, version: def.version };
  if (!enabled) return { ...base, value: false, reason: "disabled" };
  const id = String(ctx.distinct_id);
  const on = async (reason: FlagReason): Promise<FlagResult> => {
    const value = def.variants.length ? ((await variantOf(def, id)) ?? true) : true;
    return { ...base, value, reason, ...(def.payload !== null && def.payload !== undefined ? { payload: def.payload } : {}) };
  };
  if (def.targets.length) {
    const lid = id.toLowerCase();
    if (def.targets.some((t) => t.toLowerCase() === lid)) return on("target");
  }
  if (def.conditions.some((c) => !OPS.has(c.op))) return { ...base, value: false, reason: "unsupported" };
  const props = isObj(ctx.person_properties) ? ctx.person_properties : {};
  if (!def.conditions.every((c) => conditionMatches(c, props))) return { ...base, value: false, reason: "condition_mismatch" };
  if ((await hash(def.key, id)) > rollout / 100.0) return { ...base, value: false, reason: "out_of_rollout" };
  return on("rollout");
}

/** Every flag for one context, by key. */
export async function evaluateAll(defs: readonly FlagDef[], ctx: FlagContext): Promise<Record<string, FlagResult>> {
  const out: Record<string, FlagResult> = {};
  for (const r of await Promise.all(defs.map((d) => evaluate(d, ctx)))) out[r.key] = r;
  return out;
}

function fail(msg: string): never {
  throw new FlagError(msg);
}
const pct = (v: unknown, what: string): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? v : fail(`${what} is a number from 0 to 100`));
const int = (v: unknown, min: number, max: number, what: string): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max ? v : fail(`${what} is a whole number from ${min} to ${max}`));
const scalar = (v: unknown): v is string | number | boolean => (typeof v === "string" && v.length <= 1024) || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));

/**
 * A flag as `flags new/set` may store it. Missing fields take safe defaults (enabled, rollout 0: nothing changes until
 * someone rolls it out or targets ids). Throws `FlagError` with a short message on anything else. Unknown operators
 * are refused here; `evaluate` still answers `unsupported` for a definition that reached it another way.
 */
export function validateFlag(input: unknown): FlagDef {
  if (!isObj(input)) fail("a flag is a JSON object");
  const v = input;
  if (typeof v["key"] !== "string" || !KEY.test(v["key"])) fail("key is 1–200 characters of A-Z a-z 0-9 _ . -, not starting with -");
  // Flags are answered keyed by their key, overrides looked up by name: `__proto__` would set a prototype instead.
  if (v["key"] === "__proto__") fail("key __proto__ is reserved");
  const enabled = v["enabled"] === undefined ? true : typeof v["enabled"] === "boolean" ? v["enabled"] : fail("enabled is true or false");
  const rollout = v["rollout"] === undefined ? 0 : pct(v["rollout"], "rollout");

  const rawVariants = v["variants"] ?? [];
  if (!Array.isArray(rawVariants) || rawVariants.length > MAX_VARIANTS) fail(`variants is a list of at most ${MAX_VARIANTS}`);
  const variants: FlagVariant[] = (rawVariants as unknown[]).map((x) => {
    if (!isObj(x) || typeof x["key"] !== "string" || !KEY.test(x["key"])) return fail("a variant is {key, rollout} with a key of A-Z a-z 0-9 _ . -, not starting with -");
    return { key: x["key"], rollout: pct(x["rollout"], "a variant's rollout") };
  });
  if (new Set(variants.map((x) => x.key)).size !== variants.length) fail("variant keys are unique");
  if (variants.length && Math.abs(variants.reduce((s, x) => s + x.rollout, 0) - 100) > 1e-9) fail("variant rollouts sum to 100");

  const rawTargets = v["targets"] ?? [];
  if (!Array.isArray(rawTargets)) fail("targets is a list of distinct ids");
  if ((rawTargets as unknown[]).length > MAX_TARGETS) fail(`at most ${MAX_TARGETS} targets`);
  const targets = [...new Set((rawTargets as unknown[]).map((t) => (typeof t === "string" && t.length > 0 && t.length <= 200 ? safeText(t, 200) : fail("a target is a distinct id of 1–200 characters"))))];

  const rawConds = v["conditions"] ?? [];
  if (!Array.isArray(rawConds) || rawConds.length > MAX_CONDITIONS) fail(`conditions is a list of at most ${MAX_CONDITIONS}`);
  const conditions: FlagCondition[] = (rawConds as unknown[]).map((c) => {
    if (!isObj(c) || typeof c["property"] !== "string" || !c["property"] || c["property"].length > 200) return fail("a condition is {property, op, value}");
    const property = safeText(c["property"], 200);
    if (c["op"] === "is_set") return { property, op: "is_set" };
    if (c["op"] !== "exact") return fail("a condition's op is exact or is_set");
    const val = c["value"];
    if (Array.isArray(val)) {
      if (!val.length || val.length > 100 || !val.every(scalar)) return fail("an exact value list holds 1–100 strings, numbers or booleans");
      return { property, op: "exact", value: val.map((x) => (typeof x === "string" ? safeText(x, 1024) : x)) };
    }
    if (!scalar(val)) return fail("an exact value is a string, number, boolean or a list of them");
    return { property, op: "exact", value: typeof val === "string" ? safeText(val, 1024) : val };
  });

  const rawEnvs = v["environments"] ?? {};
  if (!isObj(rawEnvs) || Object.keys(rawEnvs).length > MAX_ENVIRONMENTS) fail(`environments is an object of at most ${MAX_ENVIRONMENTS}`);
  const environments: FlagDef["environments"] = {};
  for (const [name, o] of Object.entries(rawEnvs)) {
    if (!ENV_KEY.test(name) || !isObj(o)) fail("an environment override is <name>: {enabled?, rollout?}, its name A-Z a-z 0-9 _ . -, not starting with -");
    if (name === "__proto__") fail("environment __proto__ is reserved");
    const ov = o;
    const e: { enabled?: boolean; rollout?: number } = {};
    if (ov["enabled"] !== undefined) e.enabled = typeof ov["enabled"] === "boolean" ? ov["enabled"] : fail("an override's enabled is true or false");
    if (ov["rollout"] !== undefined) e.rollout = pct(ov["rollout"], "an override's rollout");
    environments[name] = e;
  }

  const payload = v["payload"] === undefined ? null : v["payload"];
  let json: string | undefined;
  try {
    json = JSON.stringify(payload);
  } catch {
    fail("payload is JSON");
  }
  if (json === undefined || enc.encode(json).byteLength > MAX_PAYLOAD_BYTES) fail(`payload is JSON of at most ${MAX_PAYLOAD_BYTES} bytes`);

  const def: FlagDef = {
    key: v["key"], enabled, rollout, variants, targets, conditions, environments,
    payload: JSON.parse(json) as unknown,
    version: v["version"] === undefined ? 1 : int(v["version"], 1, Number.MAX_SAFE_INTEGER, "version"),
  };
  if (v["description"] !== undefined && v["description"] !== null) def.description = typeof v["description"] === "string" ? safeText(v["description"], 1000) : fail("description is text");
  const g = v["guard"];
  if (g !== undefined && g !== null) {
    if (!isObj(g)) fail("guard is {issue_events, window_minutes}");
    def.guard = { issue_events: int(g["issue_events"], 1, 1_000_000, "guard.issue_events"), window_minutes: int(g["window_minutes"], 1, 10_080, "guard.window_minutes") };
  }
  return def;
}

// ---- PostHog local-evaluation definitions ----------------------------------------------------------------------------

/**
 * Where posthog-node fetches definitions for local evaluation: `GET <host>/flags/definitions?token=<project api key>
 * &send_cohorts&v=2` (posthog-node 5.x–6.x) and `GET <host>/api/feature_flag/local_evaluation?token=<project api key>
 * &send_cohorts` (4.x and the other server SDKs of that era). Both authenticate with `Authorization: Bearer
 * <personalApiKey | secretKey>` (our `flags_secret`), the project key riding in `?token=`; a 304 answers `If-None-Match`.
 */
export const LOCAL_EVAL_PATHS: readonly string[] = ["/flags/definitions", "/api/feature_flag/local_evaluation"];

/** A posthog-node property filter (`FlagProperty`) as its local evaluator reads it. */
interface PhProperty { key: string; type: "person"; operator: "exact" | "is_set"; value: unknown }
export interface PosthogFlagDefinition {
  id: number;
  name: string;
  key: string;
  active: boolean;
  deleted: false;
  ensure_experience_continuity: false;
  version: number;
  filters: {
    groups: { properties: PhProperty[]; rollout_percentage: number; variant: null }[];
    multivariate?: { variants: { key: string; rollout_percentage: number }[] };
    payloads?: Record<string, string>;
  };
}

/**
 * The flag as posthog-node's local evaluator expects it, for one environment, such that its evaluation over this
 * definition answers what `evaluate` answers:
 * - targets become a first group `distinct_id exact [ids]` at 100 % (posthog-node puts `distinct_id` into the person
 *   properties it evaluates with), so they win before the conditions, as in `evaluate`;
 * - conditions become the second group's person filters, at the flag's rollout; an unsupported condition drops that
 *   group (no group matches → false);
 * - exact values are sent as strings: posthog-node refuses to compare JSON integers locally.
 * Known gaps (each falls back to the server, which is us, or is documented): posthog-node calls a missing person
 * property inconclusive (we answer false), counts `is_set` on a `null` property as set (we do not), treats an integer
 * person property as inconclusive, and lets a caller's `person_properties.distinct_id` override the id for targets.
 */
export function toPosthogDefinition(def: FlagDef, environment: string | null, id: number): PosthogFlagDefinition {
  const { enabled, rollout } = effective(def, environment);
  const groups: PosthogFlagDefinition["filters"]["groups"] = [];
  if (def.targets.length) groups.push({ properties: [{ key: "distinct_id", type: "person", operator: "exact", value: [...def.targets] }], rollout_percentage: 100, variant: null });
  if (def.conditions.every((c) => OPS.has(c.op))) {
    groups.push({
      properties: def.conditions.map((c): PhProperty => (c.op === "is_set"
        ? { key: c.property, type: "person", operator: "is_set", value: "is_set" }
        : { key: c.property, type: "person", operator: "exact", value: (Array.isArray(c.value) ? c.value : [c.value]).map((x) => exactString(x) ?? "") })),
      rollout_percentage: rollout,
      variant: null,
    });
  }
  const filters: PosthogFlagDefinition["filters"] = { groups };
  if (def.variants.length) filters.multivariate = { variants: def.variants.map((x) => ({ key: x.key, rollout_percentage: x.rollout })) };
  if (def.payload !== null && def.payload !== undefined) {
    // Payloads ride as JSON strings, keyed by the flag's value (`"true"`, or a variant key).
    const p = JSON.stringify(def.payload);
    filters.payloads = Object.fromEntries([["true", p], ...def.variants.map((x): [string, string] => [x.key, p])]);
  }
  return { id, name: def.description ?? "", key: def.key, active: enabled, deleted: false, ensure_experience_continuity: false, version: def.version, filters };
}

/**
 * The definitions route's body. `property_matching_version: 2` turns off posthog-node's legacy truthiness match of
 * `"true"`/`"false"` values, so its `exact` is the plain case-insensitive compare `evaluate` makes. Ids are positions.
 */
export function posthogDefinitionsBody(defs: readonly FlagDef[], environment: string | null): { flags: PosthogFlagDefinition[]; group_type_mapping: Record<string, string>; cohorts: Record<string, unknown>; property_matching_version: 2 } {
  return { flags: defs.map((d, i) => toPosthogDefinition(d, environment, i + 1)), group_type_mapping: {}, cohorts: {}, property_matching_version: 2 };
}

// ---- /flags?v=2 -----------------------------------------------------------------------------------------------------

/** PostHog's reason codes where one exists (`condition_match`, `no_condition_match`, `out_of_rollout_bound`). */
const REASON: Record<FlagReason, { code: string; description: string }> = {
  target: { code: "condition_match", description: "Targeted distinct id" },
  rollout: { code: "condition_match", description: "Matched the rollout" },
  out_of_rollout: { code: "out_of_rollout_bound", description: "Out of the rollout" },
  condition_mismatch: { code: "no_condition_match", description: "No matching condition" },
  disabled: { code: "flag_disabled", description: "Flag disabled" },
  unsupported: { code: "unsupported", description: "Unsupported condition" },
};

export interface FlagsV2Detail {
  key: string;
  enabled: boolean;
  variant: string | null;
  reason: { code: string; description: string };
  metadata: { id?: number; version: number; payload?: string };
}

/**
 * The `/flags?v=2` answer posthog-js and posthog-node read (@posthog/core `PostHogV2FlagsResponse`): per flag
 * `{key, enabled, variant, reason, metadata}`, the payload JSON-encoded as a string. posthog-node 6.x asks `?v=4` and
 * reads a record without a typed `value` as this v2 shape (config version 1).
 */
export function flagsV2Response(results: Record<string, FlagResult>, requestId: string): { flags: Record<string, FlagsV2Detail>; errorsWhileComputingFlags: false; requestId: string } {
  const flags: Record<string, FlagsV2Detail> = {};
  for (const [key, r] of Object.entries(results)) {
    const metadata: FlagsV2Detail["metadata"] = { version: r.version };
    if (r.value !== false && r.payload !== undefined && r.payload !== null) metadata.payload = JSON.stringify(r.payload);
    flags[key] = { key, enabled: r.value !== false, variant: typeof r.value === "string" ? r.value : null, reason: { ...REASON[r.reason] }, metadata };
  }
  return { flags, errorsWhileComputingFlags: false, requestId };
}

/** A gate without config: no flags, and the error bit, so SDKs keep their defaults. */
export function flagsV2Error(): { flags: Record<string, never>; errorsWhileComputingFlags: true } {
  return { flags: {}, errorsWhileComputingFlags: true };
}
