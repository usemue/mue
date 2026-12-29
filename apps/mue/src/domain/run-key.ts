// A run's key (ADR 0023), and the run a key a person typed names. Pure, for the server, the CLI and the browser alike.

/**
 * The key a thread stores, a wrapper's advert is matched on and a provider hold covers the first part of. T3 Code's is
 * `provider:model:effort`, as before runs named an adapter; any other adapter's is prefixed (`factory/default:…`), since
 * T3 Code has providers of the same names (`antigravity`).
 */
export function runKey(r: { adapter?: string | undefined; provider: string; model: string; effort: string }): string {
  return `${(r.adapter ?? "t3code") === "t3code" ? "" : `${r.adapter}/`}${r.provider}:${r.model}:${r.effort}`;
}

/** A run as a wrapper advertises it. `options`: what its model takes beside the effort; absent from a wrapper that has none, or is from before options. */
export interface AdvertRun { adapter?: string; provider: string; model: string; efforts?: string[]; options?: RunOption[] }

/** A name as an advert gives one: it must match what configuration says later, so it is taken as it is or not at all. */
export const isRunName = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 200 && v.isWellFormed() && !/\p{Cc}/u.test(v);

/** Whether something a wrapper sent, or that was stored as it was sent, is a run. What it says of its options is `takenBy`'s to read. */
export function isAdvertRun(v: unknown): v is AdvertRun {
  const r = v as Partial<Record<keyof AdvertRun, unknown>> | null | undefined;
  return isRunName(r?.provider) && isRunName(r.model) && (r.adapter === undefined || isRunName(r.adapter)) && (r.efforts === undefined || (Array.isArray(r.efforts) && r.efforts.every(isRunName)));
}

/** The runs of a wrapper's advert, without what is none: no reader of a stored advert meets another shape. */
export const advertRuns = (runs: unknown): AdvertRun[] =>
  (Array.isArray(runs) ? runs : []).filter(isAdvertRun).map((r) => (r.options === undefined ? r : { ...r, options: takenBy(r) }));

/** The keys of everything a wrapper's advert offers: every run at each of its efforts (`default` when it lists none), and scripts. */
export function runKeysFor(a: { runs: AdvertRun[]; scripts?: boolean }): string[] {
  const keys: string[] = [];
  for (const r of a.runs.filter(isAdvertRun)) {
    for (const e of r.efforts?.length ? r.efforts : ["default"]) keys.push(runKey({ ...r, effort: e }));
  }
  if (a.scripts) keys.push("script");
  return keys;
}

// ---- a run's options: what its model takes beside the effort (`fastMode`, `serviceTier`), as T3 Code describes them ----

export type OptionValue = string | number | boolean;
export type RunOptions = Readonly<Record<string, OptionValue>>;
/** Options to change on those beneath: a value sets one, null takes it off. */
export type OptionChanges = Readonly<Record<string, OptionValue | null>>;
/** An option a wrapper advertises for a model: on or off (`boolean`), or one of `values` (`select`). */
export interface RunOption { id: string; type: "boolean" | "select"; values?: string[] }

/** `value` as the option takes it, typed; undefined when it does not. `true` and `"true"` are the same, however it was written. */
export function optionValue(o: RunOption, value: OptionValue): string | boolean | undefined {
  const text = String(value);
  if (o.type === "boolean") return text === "true" ? true : text === "false" ? false : undefined;
  return o.values?.includes(text) ? text : undefined;
}

/** `was` with these changes; `clear`: with none of `was`. */
export function changedOptions(was: RunOptions, changes: OptionChanges = {}, clear = false): RunOptions {
  return Object.fromEntries(Object.entries({ ...(clear ? {} : was), ...changes }).filter((e): e is [string, OptionValue] => e[1] !== null));
}

/** Options as a person reads and types them: `fastMode=true, serviceTier=priority`; `none`. */
export const optionsText = (o: RunOptions): string => Object.entries(o).map(([k, v]) => `${k}=${v}`).sort().join(", ") || "none";
/** Options after the run they go with: ` with fastMode=true`; for none nothing, or ` with no options` where that must be said (`sayNone`). */
export const withOptions = (o: RunOptions | undefined, sayNone = false): string => (o && Object.keys(o).length ? ` with ${optionsText(o)}` : sayNone ? " with no options" : "");
/** What a model takes, in words: `fastMode, serviceTier (default or priority)`. */
export const takesText = (list: readonly RunOption[]): string => list.map((o) => (o.type === "boolean" ? o.id : `${o.id} (${(o.values ?? []).join(" or ")})`)).join(", ");

/** The options a run says its model takes, without what is none. */
const takenBy = (r: AdvertRun): RunOption[] => (Array.isArray(r.options) ? (r.options as unknown[]) : []).flatMap((v): RunOption[] => {
  const o = v as Partial<Record<keyof RunOption, unknown>> | null;
  if (!isRunName(o?.id)) return [];
  if (o.type === "boolean") return [{ id: o.id, type: "boolean" }];
  const values = o.type === "select" && Array.isArray(o.values) ? o.values.filter(isRunName) : [];
  return values.length ? [{ id: o.id, type: "select", values }] : [];
});

/** Why an advert that offers the run `key` does not take these options on it, or null; also null when it does not offer the run at all, which is the caller's to say. */
export function optionProblem(a: { runs: AdvertRun[] }, key: string, options: RunOptions): string | null {
  const asked = Object.entries(options);
  const r = asked.length ? a.runs.find((x) => runKeysFor({ runs: [x] }).includes(key)) : undefined;
  if (!r) return null;
  const takes = takenBy(r);
  const bad = asked.flatMap(([id, v]) => {
    const o = takes.find((x) => x.id === id);
    return !o ? [`${r.model} takes no option ${id}`] : optionValue(o, v) === undefined ? [`${id} is ${o.type === "boolean" ? "true or false" : (o.values ?? []).join(" or ")}, not ${v}`] : [];
  });
  return bad.length ? `${bad.join("; ")} (${takes.length ? `it takes ${takesText(takes)}` : "that wrapper advertises none for it"})` : null;
}

/** The `provider:model` part of a run key: options are a model's, whatever the effort. */
export const modelOf = (key: string): string => key.slice(0, key.lastIndexOf(":"));

/** What any of several wrappers takes for one model: an option's values together. */
export function joinOptions(lists: readonly (readonly RunOption[])[]): RunOption[] {
  const out = new Map<string, RunOption>();
  for (const o of lists.flat()) {
    const was = out.get(o.id);
    out.set(o.id, was?.values && o.values ? { ...was, values: [...new Set([...was.values, ...o.values])] } : was ?? o);
  }
  return [...out.values()];
}

/** What each model of these adverts takes, by `modelOf` its key; models that take none are left out. */
export function optionsByModel(adverts: readonly { runs: AdvertRun[] }[]): Record<string, RunOption[]> {
  const out: Record<string, RunOption[]> = {};
  for (const r of adverts.flatMap((a) => a.runs.filter(isAdvertRun))) {
    const model = modelOf(runKey({ ...r, effort: "default" })), list = joinOptions([out[model] ?? [], takenBy(r)]);
    if (list.length) out[model] = list;
  }
  return out;
}

/** An option as a person types it (`--option key=value`): `true` and `false` are switches, nothing after the `=` takes it off (null). Null when it is none. */
export function parseOption(text: string): [string, OptionValue | null] | null {
  const m = /^\s*([^=\s]+)\s*=\s*(.*?)\s*$/s.exec(text);
  if (!m) return null;
  return [m[1]!, m[2] === "" ? null : m[2] === "true" ? true : m[2] === "false" ? false : m[2]!];
}

/** A run as a request or a file names it: `provider` left out where the adapter has only one, `effort` for its default. */
export interface RunFields { adapter: string; provider?: string; model: string; effort?: string }

/**
 * A run key as a person types it (`mue override --run`): `[adapter/]provider:model[:effort]`, the shape `runKey` makes;
 * null when it is none. The effort starts at the last `:`, so a model that holds one needs its effort after it.
 */
export function parseRunKey(text: string): RunFields | null {
  const m = /^(?:([^/:\s]+)\/)?([^/:\s]+):(\S+)$/.exec(text.trim());
  if (!m) return null;
  const cut = m[3]!.lastIndexOf(":");
  const [model, effort] = cut < 0 ? [m[3]!, undefined] : [m[3]!.slice(0, cut), m[3]!.slice(cut + 1)];
  if (!model || effort === "") return null;
  const adapter = m[1] ?? "t3code";
  // `default` is what the key calls an only provider, which the run itself leaves out.
  return { adapter, ...(adapter !== "t3code" && m[2] === "default" ? {} : { provider: m[2]! }), model, ...(effort ? { effort } : {}) };
}

/** What `parseRunKey` reads, as an input's `pattern`. */
export const RUN_KEY = String.raw`\s*(?:[^\/:\s]+\/)?[^\/:\s]+:\S+\s*`;

/** The layers that choose a run (ADR 0023), as `mue why` and the pages name them. */
export const RUN_LAYER: Record<string, string> = { thread: "this thread's override", lineage: "its lineage's override", own_agent: "its person's choice", project: "its project's settings", template: "its lead template", reroute: "its channel's reroute", channel: "its channel" };

/** The key of a run as a file names it. */
export const runFieldsKey = (r: RunFields): string => runKey({ adapter: r.adapter, provider: r.provider ?? "default", model: r.model, effort: r.effort ?? "default" });
