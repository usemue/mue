// Changes to every `process.run` a configuration's files hold, the rest of each file left as written: the one-time move to
// runs that name their adapter (ADR 0023), and the undo of what the previous release refuses (`admin drop-…`).
import { isMap, isScalar, type YAMLMap } from "yaml";
import type { AdapterKind } from "../schema/config.ts";
import { canonical, ConfigError, dirname, type Files, joinPath } from "./config.ts";
import { parse, parseDocument } from "./config-yaml.ts";
import { SERVER_ADAPTERS } from "./runs.ts";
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
 * The undo of sign-in providers (ADR 0030), for a server that refuses them: `auth:` in ops/installation.yaml, `emails:` on
 * member files and `delivery: server` in secrets.yaml. Such a secret then reads as one a run could get, and has no grant
 * that would let one. A file it cannot change is a ConfigError naming it.
 */
export function droppedSso(files: Files): Files {
  const out: Files = {};
  for (const [path, text] of Object.entries(files)) {
    const paths = path === "ops/installation.yaml" ? () => [["auth"]]
      : path === "secrets.yaml" ? () => Object.entries((parse(text) ?? {}) as Record<string, { delivery?: unknown } | null>).filter(([, d]) => d?.delivery === "server").map(([name]) => [name, "delivery"])
      : /^people\/members\/[a-z0-9][a-z0-9-]*\.yaml$/.test(path) ? () => [["emails"]] : null;
    if (!paths) continue;
    try {
      const next = cutPaths(text, paths());
      if (next !== null) out[path] = next;
    } catch (e) {
      throw new ConfigError([{ path, message: `what sign-in providers added cannot be taken out (${(e as Error).message})` }]);
    }
  }
  return out;
}

/**
 * The undo of a wrapper's step's `process.run.environment` (ADR 0029), for a server that refuses it there: such a step then
 * goes to any wrapper that offers its run. A cloud runner's step keeps its own, written into its file where it came from a
 * base the key is taken out of. A file it cannot change is a ConfigError naming it.
 */
export function droppedStepEnvironments(files: Files): Files {
  const read = new Map<string, { up: string | null; run: RunYaml }>();
  const fileAt = (path: string) => {
    let f = read.get(path);
    if (!f) {
      const text = files[path] ?? "", up = (parse(text) as { extends?: unknown } | null)?.extends;
      read.set(path, f = { up: typeof up === "string" ? joinPath(dirname(path), up) : null, run: runOf(text) ?? {} });
    }
    return f;
  };
  const cut = new Set<string>(), kept: { path: string; from: string; environment: unknown }[] = [];
  for (const path of Object.keys(files)) {
    if (!/^channels\/.+\/channel\.yaml$/.test(path)) continue;
    // The file and the bases it extends, nearest first: the first that has a key says it.
    const chain = [path];
    for (let up = fileAt(path).up; up !== null && !chain.includes(up); up = fileAt(up).up) chain.push(up);
    const from = chain.filter((p) => fileAt(p).run["environment"] !== undefined);
    if (!from.length) continue;
    const adapter = chain.map((p) => fileAt(p).run["adapter"]).find((a) => a !== undefined) ?? "t3code";
    if (SERVER_ADAPTERS.includes(adapter as AdapterKind)) kept.push({ path, from: from[0]!, environment: fileAt(from[0]!).run["environment"] });
    else for (const p of from) cut.add(p);
  }
  const out: Files = {};
  const change = (path: string, next: () => string | null) => {
    try {
      const text = next();
      if (text !== null) out[path] = text;
    } catch (e) {
      throw new ConfigError([{ path, message: `its run cannot be rewritten (${(e as Error).message})` }]);
    }
  };
  for (const path of cut) change(path, () => cutPaths(files[path]!, [[...RUN, "environment"]]));
  for (const k of kept) if (cut.has(k.from)) change(k.path, () => edit(files[k.path]!, (doc) => doc.setIn([...RUN, "environment"], k.environment), { lineWidth: 0 }));
  return out;
}
