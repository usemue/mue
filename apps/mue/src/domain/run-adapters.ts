// The one-time move to runs that name their adapter (ADR 0023), and its undo: `adapter: t3code` put into, or taken out
// of, every `process.run` a configuration's files hold, the rest of each file left as written.
import { isMap, isScalar, parse, parseDocument, type Node, type YAMLMap } from "yaml";
import { canonical, ConfigError, type Files } from "./config.ts";
import { edit } from "./yaml-edit.ts";

const RUN = ["process", "run"];
/** The files a run is written in: a channel's own, and the `_*.yaml` bases channels extend. */
const HOLDS_RUN = /^channels\/.+\/channel\.yaml$|\/_[^/]+\.yaml$/;

type RunYaml = Record<string, unknown>;
const runOf = (text: string): RunYaml | null => {
  const run = (parse(text) as { process?: { run?: unknown } } | null)?.process?.run;
  return run && typeof run === "object" && !Array.isArray(run) ? (run as RunYaml) : null;
};
/** `text` with its run replaced by `run`, as data: what an edit of the text must parse to. */
const wanted = (text: string, run: RunYaml) => {
  const data = parse(text) as { process: Record<string, unknown> };
  return canonical({ ...data, process: { ...data.process, run } });
};
const says = (text: string, want: string) => {
  try {
    return canonical(parse(text)) === want;
  } catch {
    return false;
  }
};
const startOf = (key: unknown) => (isScalar(key) ? key.range?.[0] : undefined);

/** `text` with its run naming T3 Code, on its first line or before its first key; null when it holds no run, or one that names its adapter. */
export function nameAdapter(text: string): string | null {
  const run = runOf(text);
  if (!run || run["adapter"] !== undefined) return null;
  const node = parseDocument(text).getIn(RUN, true) as YAMLMap | undefined;
  const at = isMap(node) ? startOf(node.items[0]?.key) : undefined;
  if (at !== undefined) {
    const indent = text.slice(text.lastIndexOf("\n", at - 1) + 1, at);
    const line = /^\s*$/.test(indent) ? `adapter: t3code${(node as YAMLMap).flow ? "," : ""}\n${indent}` : "adapter: t3code, ";
    const out = text.slice(0, at) + line + text.slice(at);
    if (says(out, wanted(text, { adapter: "t3code", ...run }))) return out;
  }
  // A shape the insert cannot handle (an alias, an empty map): the run is written out again.
  return edit(text, (doc) => doc.setIn(RUN, doc.createNode({ adapter: "t3code", ...run })), { lineWidth: 0 });
}

/** `text` without the run's `key` entry, every comment kept; null when the run is not a map written in place that holds it. */
function cutKey(text: string, key: string): string | null {
  const node = parseDocument(text).getIn(RUN, true) as YAMLMap | undefined;
  const items = isMap(node) ? node.items : [];
  const pair = items.find((p) => isScalar(p.key) && p.key.value === key);
  const from = startOf(pair?.key), to = (pair?.value as Node | null | undefined)?.range?.[1];
  if (from === undefined || to === undefined) return null;
  const before = text.slice(0, from), after = text.slice(to);
  if (!node!.flow) {
    // A block map left with no key would read as null.
    if (items.length === 1) return `${before}{}${after}`;
    const line = before.lastIndexOf("\n") + 1, rest = /^[ \t]*(\r?\n|$)/.exec(after);
    return rest && !before.slice(line).trim() ? before.slice(0, line) + after.slice(rest[0].length) : before + after;
  }
  const comma = /^\s*,/.exec(after);
  if (!comma) return before.replace(/,[ \t]*$/, "") + after;
  const next = after.slice(comma[0].length), line = before.lastIndexOf("\n") + 1, rest = /^[ \t]*\r?\n/.exec(next);
  if (rest && !before.slice(line).trim()) return before.slice(0, line) + next.slice(rest[0].length);
  // A comment needs the space before it.
  return before + (/^[ \t]*#/.test(next) ? next : next.replace(/^[ \t]+/, ""));
}

/**
 * The undo, for a server from before ADR 0023, which refuses the keys: `nameAdapter`'s own edits come out as they went in.
 * That server refuses `options:` too, beside `adapter: t3code` or in a run that takes its adapter from a base: a model's
 * options (`droppedOptions`) go with it. Null when there is nothing to take out.
 */
export function dropAdapter(text: string): string | null {
  const run = runOf(text);
  if (!run || (run["adapter"] ?? "t3code") !== "t3code") return null;
  const keys = ["adapter", "options"].filter((k) => k in run);
  if (!keys.length) return null;
  const { adapter: _, options: _o, ...rest } = run;
  const out = keys.reduce<string | null>((t, k) => t && cutKey(t, k), text);
  if (out !== null && says(out, wanted(text, rest))) return out;
  const again = edit(text, (doc) => {
    if (!isMap(doc.getIn(RUN, true))) return doc.setIn(RUN, doc.createNode(rest));
    for (const k of keys) doc.deleteIn([...RUN, k]);
  }, { lineWidth: 0 });
  // An alias elsewhere to what went would now read as something else.
  if (!says(again, wanted(text, rest))) throw new Error("another part of the file refers to the run's adapter or options");
  return again;
}

/**
 * The undo of a T3 Code run's `options:` (ADR 0023), for a server from before them, which refuses any: its runs start
 * with the model's own defaults. A file it cannot change is a ConfigError naming it.
 */
export const droppedOptions = (files: Files): Files =>
  changedRuns(files, (text) => ((runOf(text)?.["adapter"] ?? "t3code") === "t3code" ? cutPaths(text, [[...RUN, "options"]]) : null));

/** The keys run overrides, and the reroutes after them, added (ADR 0023): a channel's or a base's, and a lead template's front matter. */
const OVERRIDE_KEYS = [["access", "grants", "overflow"], ["ops", "run_override"], ["ops", "reroute"]];
const TEMPLATE = /^policies\/leads\/[^/]+\.md$/;

const without = (data: unknown, [key, ...rest]: string[]): unknown => {
  if (!data || typeof data !== "object" || !(key! in data)) return data;
  const { [key!]: was, ...others } = data as Record<string, unknown>;
  return rest.length ? { ...others, [key!]: without(was, rest) } : others;
};

/** `yaml` without `paths`, comments kept; null when it holds none of them. */
function cutPaths(yaml: string, paths: string[][]): string | null {
  const data: unknown = parse(yaml);
  const want = canonical(paths.reduce(without, data));
  if (canonical(data) === want) return null;
  const out = edit(yaml, (doc) => { for (const p of paths) if (doc.hasIn(p)) doc.deleteIn(p); }, { lineWidth: 0 });
  if (!says(out, want)) throw new Error("another part of the file refers to what would be taken out");
  return out;
}

/**
 * The undo of what run overrides added to the configuration (ADR 0023), for a server from before them, which refuses the
 * keys: every file that holds a channel's `overflow` or `run_override`, a run's `options`, or a lead template's `run`,
 * without it. Unlike `dropAdapter`'s, those keys take meaning with them. A file it cannot change is a ConfigError naming it.
 */
export function droppedOverrides(given: Files): Files {
  const options = droppedOptions(given), files = { ...given, ...options };
  const out = { ...options, ...changedRuns(files, (text) => cutPaths(text, OVERRIDE_KEYS)) };
  for (const [path, text] of Object.entries(files)) {
    const front = TEMPLATE.test(path) ? /^---\n([\s\S]*?)\n---\n?/.exec(text) : null;
    if (!front) continue;
    try {
      const yaml = cutPaths(front[1]!, [["run"]]);
      if (yaml !== null) out[path] = `---\n${yaml.trimEnd()}\n---\n${text.slice(front[0].length)}`;
    } catch (e) {
      throw new ConfigError([{ path, message: `its run cannot be taken out (${(e as Error).message})` }]);
    }
  }
  return out;
}

/** The undo of `ops.reroute` alone, and of runs' `options` after it, for a server from before channel reroutes, as `droppedOverrides` is for one before both. */
export function droppedReroutes(files: Files): Files {
  const options = droppedOptions(files);
  return { ...options, ...changedRuns({ ...files, ...options }, (text) => cutPaths(text, [["ops", "reroute"]])) };
}

/**
 * The undo of `contacts:` in taxonomy/tags.yaml, for a server from before Rolodex (ADR 0024), which refuses the key; or of
 * its `agents:` alone (`droppedContactAgents`), for one from before agents wrote there. A file it cannot change is a
 * ConfigError naming it.
 */
export const droppedContacts = (files: Files): Files => droppedTags(files, ["contacts"]);
export const droppedContactAgents = (files: Files): Files => droppedTags(files, ["contacts", "agents"]);
function droppedTags(files: Files, key: string[]): Files {
  const path = "taxonomy/tags.yaml", text = files[path];
  if (text === undefined) return {};
  try {
    const next = cutPaths(text, [key]);
    return next === null ? {} : { [path]: next };
  } catch (e) {
    throw new ConfigError([{ path, message: `its ${key.join(".")}: cannot be taken out (${(e as Error).message})` }]);
  }
}

/**
 * The undo of `dm:` on the apps in ops/connectors.yaml, for a server from before DM assistants (ADR 0026), which refuses
 * the key: each is a plain kind app again. A file it cannot change is a ConfigError naming it.
 */
export function droppedDms(files: Files): Files {
  const path = "ops/connectors.yaml", text = files[path];
  if (text === undefined) return {};
  try {
    const paths = Object.entries((parse(text) ?? {}) as Record<string, { apps?: Record<string, unknown> } | null>)
      .flatMap(([c, d]) => Object.keys(d?.apps ?? {}).map((a) => [c, "apps", a, "dm"]));
    const next = cutPaths(text, paths);
    return next === null ? {} : { [path]: next };
  } catch (e) {
    throw new ConfigError([{ path, message: `its dm: cannot be taken out (${(e as Error).message})` }]);
  }
}

/**
 * Every file `change` changes, with its new text. A base nothing extends may not parse; it is left alone. A file that
 * parses and cannot be changed is a ConfigError naming it, never skipped.
 */
export function changedRuns(files: Files, change: (text: string) => string | null): Files {
  const out: Files = {};
  for (const [path, text] of Object.entries(files)) {
    if (!HOLDS_RUN.test(path)) continue;
    try {
      parse(text);
    } catch {
      continue; // Not YAML: no channel compiles from it.
    }
    try {
      const next = change(text);
      if (next !== null) out[path] = next;
    } catch (e) {
      throw new ConfigError([{ path, message: `its run cannot be rewritten (${(e as Error).message})` }]);
    }
  }
  return out;
}

/**
 * The undo of `own_agents:` in ops/installation.yaml and `own_agent_of:` on member files, for a server from before own
 * agents (ADR 0027), which refuses both. A file it cannot change is a ConfigError naming it.
 */
export function droppedOwnAgents(files: Files): Files {
  const out: Files = {};
  for (const [path, text] of Object.entries(files)) {
    const key = path === "ops/installation.yaml" ? "own_agents" : /^people\/members\/[^/]+\.yaml$/.test(path) ? "own_agent_of" : null;
    if (!key) continue;
    try {
      const next = cutPaths(text, [[key]]);
      if (next !== null) out[path] = next;
    } catch (e) {
      throw new ConfigError([{ path, message: `its ${key}: cannot be taken out (${(e as Error).message})` }]);
    }
  }
  return out;
}

/** Every lead template whose front matter's `run` `change` changes, with its new text. */
function changedTemplates(files: Files, change: (yaml: string) => string | null): Files {
  const out: Files = {};
  for (const [path, text] of Object.entries(files)) {
    const front = TEMPLATE.test(path) ? /^---\n([\s\S]*?)\n---\n?/.exec(text) : null;
    if (!front) continue;
    try {
      const yaml = change(front[1]!);
      if (yaml !== null) out[path] = `---\n${yaml.trimEnd()}\n---\n${text.slice(front[0].length)}`;
    } catch (e) {
      throw new ConfigError([{ path, message: `its run cannot be rewritten (${(e as Error).message})` }]);
    }
  }
  return out;
}

/**
 * The undo of Devin (ADR 0028) alone, for a server whose only cloud adapter is Factory: its runners go, and each such run
 * becomes one of Factory's of a model named `devin`, which nobody offers, so what would have run there waits. Factory takes
 * the same `budget` and `environment`, which a base may share; `options.devin_mode` goes wherever it is written.
 */
export function droppedDevin(files: Files): Files {
  const to = (at: string[]) => (text: string): string | null => {
    const cut = cutPaths(text, [[...at, "options", "devin_mode"]]), now = cut ?? text;
    const run = at.reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as RunYaml)[k] : undefined), parse(now)) as RunYaml | undefined;
    return run?.["adapter"] === "devin" ? edit(now, (doc) => doc.setIn([...at, "adapter"], "factory"), { lineWidth: 0 }) : cut;
  };
  const out: Files = { ...changedRuns(files, to(RUN)), ...changedTemplates(files, to(["run"])) };
  const path = "ops/runners.yaml", text = files[path];
  if (text === undefined) return out;
  try {
    const next = cutPaths(text, Object.entries((parse(text) ?? {}) as Record<string, { adapter?: unknown } | null>).filter(([, r]) => r?.adapter === "devin").map(([name]) => [name]));
    return next === null ? out : { ...out, [path]: next };
  } catch (e) {
    throw new ConfigError([{ path, message: `its Devin runners cannot be taken out (${(e as Error).message})` }]);
  }
}

/**
 * The undo of runners (ADR 0028), for a server that refuses `ops/runners.yaml` and `adapter: factory`: the file goes, and
 * each such run becomes one of a T3 Code provider named `factory`, which nobody offers, without its budget. So every revision still compiles,
 * and what would have run there waits. A file it cannot change is a ConfigError naming it.
 */
export function droppedRunners(given: Files): Record<string, string | null> {
  const budgets = droppedBudgets(given), files = { ...given, ...budgets };
  const to = (at: string[]) => (text: string): string | null => {
    const run = at.reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as RunYaml)[k] : undefined), parse(text)) as RunYaml | undefined;
    if (run?.["adapter"] !== "factory") return null;
    return edit(text, (doc) => {
      doc.setIn([...at, "adapter"], "t3code");
      doc.setIn([...at, "provider"], "factory");
      doc.deleteIn([...at, "options"]);
    }, { lineWidth: 0 });
  };
  const out: Record<string, string | null> = { ...budgets, ...changedRuns(files, to(RUN)) };
  if (files["ops/runners.yaml"] !== undefined) out["ops/runners.yaml"] = null;
  return { ...out, ...changedTemplates(files, to(["run"])) };
}

/** The undo of work on cloud runners (ADR 0028) alone, for a server that runs leads there only: a channel's `process.run.environment` and a runner's `work`, which it refuses, and Devin, which came after (`droppedDevin`). */
export function droppedWork(given: Files): Files {
  const devin = droppedDevin(given), files = { ...given, ...devin };
  const out = { ...devin, ...changedRuns(files, (text) => cutPaths(text, [[...RUN, "environment"]])) };
  const path = "ops/runners.yaml", text = files[path];
  if (text === undefined) return out;
  try {
    const next = cutPaths(text, Object.keys((parse(text) ?? {}) as object).map((name) => [name, "work"]));
    return next === null ? out : { ...out, [path]: next };
  } catch (e) {
    throw new ConfigError([{ path, message: `its work cannot be taken out (${(e as Error).message})` }]);
  }
}

/**
 * The undo of hosted assistants (ADR 0027) for a server with budgets and without them: `own_agents.hosted` and
 * `policy: cloud` go, and so do a runner's `max_budget: unlimited`, which leaving it out says too, and a `capacity` it refuses.
 * What came after them goes too (`droppedWork`).
 */
export function droppedHosting(given: Files): Files {
  const work = droppedWork(given), files = { ...given, ...work };
  const out: Files = { ...work };
  const paths: Record<string, (yaml: any) => string[][]> = {
    "ops/installation.yaml": (y) => [["own_agents", "hosted"], ...(y?.own_agents?.policy === "cloud" ? [["own_agents", "policy"]] : [])],
    "ops/runners.yaml": (y) => Object.entries<any>(y ?? {}).flatMap(([name, r]) => [
      ...(r?.max_budget === "unlimited" ? [[name, "max_budget"]] : []), ...(r?.capacity === "unlimited" || r?.capacity > 20 ? [[name, "capacity"]] : []),
    ]),
  };
  for (const [path, of] of Object.entries(paths)) {
    const text = files[path];
    if (text === undefined) continue;
    try {
      const next = cutPaths(text, of(parse(text)));
      if (next !== null) out[path] = next;
    } catch (e) {
      throw new ConfigError([{ path, message: `what hosted assistants added cannot be taken out (${(e as Error).message})` }]);
    }
  }
  return out;
}

/** The undo of a channel's `process.run.budget` and a runner's `max_budget` alone, for a server from before budgets (ADR 0028), which refuses both, and hosted assistants with them. */
export function droppedBudgets(given: Files): Files {
  const hosting = droppedHosting(given), files = { ...given, ...hosting };
  const out = { ...hosting, ...changedRuns(files, (text) => cutPaths(text, [[...RUN, "budget"]])) };
  const path = "ops/runners.yaml", text = files[path];
  if (text === undefined) return out;
  try {
    const next = cutPaths(text, Object.keys((parse(text) ?? {}) as object).map((name) => [name, "max_budget"]));
    return next === null ? out : { ...out, [path]: next };
  } catch (e) {
    throw new ConfigError([{ path, message: `its max_budget cannot be taken out (${(e as Error).message})` }]);
  }
}

/** The undo of `policy:`, `setup_guidance:` and `hosted:` in `own_agents:` alone, for a server that refuses them. */
export function droppedOwnAgentSetup(files: Files): Files {
  const path = "ops/installation.yaml", text = files[path];
  if (text === undefined) return {};
  try {
    const next = cutPaths(text, [["own_agents", "policy"], ["own_agents", "setup_guidance"], ["own_agents", "hosted"]]);
    return next === null ? {} : { [path]: next };
  } catch (e) {
    throw new ConfigError([{ path, message: `its own_agents.policy and setup_guidance cannot be taken out (${(e as Error).message})` }]);
  }
}
