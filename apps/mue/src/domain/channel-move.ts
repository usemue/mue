// Moving a channel under another parent (or to the top level) as one configuration change: its folder, with its
// sub-channels, prompts, scripts and bases, goes to the new place, and every reference the move would break is
// written again (channel files, installation, teams, telemetry policies' `issues_channel` and the email routing table). Channel IDs do not change, so threads, schedules and hidden lists stay attached. Pure: the server runs
// it on the whole active configuration (`channels.move`); the flow canvas only uses `movedPath` for its preview.
import type { Document } from "yaml";
import { dirname, joinPath } from "./config.ts";
import { parse } from "./config-yaml.ts";
import { edit, relativeChannel, unpadLists } from "./yaml-edit.ts";

export interface Moved {
  /** The channel's new path. */
  path: string;
  /** Draft changes: old files removed (null), new ones written, references elsewhere updated. */
  changes: Record<string, string | null>;
  /** How many channels moved: the channel and its sub-channels. */
  channels: number;
  /**
   * Everything the move was worked out from that it does not itself change, as folders (ending in `/`) and files.
   * If any of it changes before the move is applied, the move is no longer the one that was checked: the moved folder,
   * the destination folder (empty), the new parent's channel.yaml, and every `_*.yaml` base outside the moved folder
   * that a moved channel extends (its routes resolve from the channel, so they would follow it). Files the move
   * changes are not listed: a draft already refuses to merge when one of those changed.
   */
  unchanged: string[];
}

const CHANNEL_FILE = /^channels\/(.+)\/channel\.yaml$/;
/** Whether `ref`, read from `dir`, still lands on `target`. */
const lands = (dir: string, ref: string, target: string) => { try { return joinPath(dir, ref) === target; } catch { return false; } };

/** The path a channel gets under `parent` ("" for the top level): its own name, or the next free one. */
export function movedPath(paths: readonly string[], from: string, parent: string): string {
  const name = from.split("/").pop()!;
  const at = (n: string) => (parent ? `${parent}/${n}` : n);
  const taken = (p: string) => p !== from && paths.some((x) => x === p || x.startsWith(`${p}/`));
  let path = at(name);
  for (let n = 2; taken(path); n++) path = at(`${name}-${n}`);
  return path;
}

/**
 * Move the channel at `from` under the channel at `parent` ("" for the top level). `files` is the whole configuration
 * bundle: a reference this function cannot see would be left pointing at the wrong place.
 */
export function moveChannel(files: Readonly<Record<string, string>>, from: string, parent: string): Moved {
  const channelPaths = new Set(Object.keys(files).flatMap((f) => CHANNEL_FILE.exec(f)?.[1] ?? []));
  if (!channelPaths.has(from)) throw new Error(`#${from} is not a channel.`);
  if (parent && !channelPaths.has(parent)) throw new Error(`#${parent} is not a channel.`);
  if (parent === from || parent.startsWith(`${from}/`)) throw new Error("A channel cannot go inside itself or one of its sub-channels.");
  const dest = movedPath(Object.keys(files).filter((f) => f.startsWith("channels/")).map((f) => dirname(f.slice(9))), from, parent);
  if (dest === from) throw new Error(`#${from} is already there.`);

  const mapPath = (p: string) => (p === from || p.startsWith(`${from}/`) ? dest + p.slice(from.length) : p);
  const mapFile = (f: string) => (f.startsWith(`channels/${from}/`) ? `channels/${mapPath(f.slice(9))}` : f);

  /** A channel reference written from `at` (old path) for a channel now at `next`: rewritten only if it would break. */
  const channelRef = (ref: unknown, at: string, next: string): unknown => {
    if (typeof ref !== "string" || ref.startsWith("ch_") || ref.startsWith("fields.")) return ref;
    let target: string;
    try { target = ref.startsWith("/") ? joinPath("", ref) : ref.startsWith(".") ? joinPath(at, ref) : ref; } catch { return ref; }
    if (!channelPaths.has(target)) return ref;
    const moved = mapPath(target);
    if (ref.startsWith("/")) return moved === target ? ref : `/${moved}`;
    if (!ref.startsWith(".")) return moved;
    return lands(next, ref, moved) ? ref : relativeChannel(next, moved);
  };
  /** A file path written in a file in `dir` (old) that now sits in `next`. */
  const fileRef = (ref: unknown, dir: string, next: string): unknown => {
    if (typeof ref !== "string") return ref;
    let target: string;
    try { target = joinPath(ref.startsWith("/") ? "" : dir, ref); } catch { return ref; }
    const moved = mapFile(target);
    if (ref.startsWith("/")) return moved === target ? ref : `/${moved}`;
    return lands(next, ref, moved) ? ref : relativeChannel(next, moved);
  };
  /** Rewrite the values at these paths; the file is left byte for byte when nothing changes. */
  const rewrite = (text: string, fn: (get: (path: (string | number)[]) => unknown, set: (path: (string | number)[], v: unknown) => void, js: Record<string, unknown>) => void) => {
    let changed = false;
    const out = unpadLists(edit(text, (doc: Document) => {
      const js = (doc.toJS() ?? {}) as Record<string, unknown>;
      fn((p) => doc.getIn(p), (p, v) => { if (doc.getIn(p) !== v) { doc.setIn(p, v); changed = true; } }, js);
    }));
    return changed ? out : text;
  };

  const changes: Record<string, string | null> = {};
  for (const [file, text] of Object.entries(files)) {
    const next = mapFile(file);
    let out = text;
    const yaml = /\.yaml$/.test(file);
    if (yaml && file.startsWith("channels/") && (CHANNEL_FILE.test(file) || /\/_[^/]+\.yaml$/.test(file))) {
      const dir = dirname(file), nextDir = dirname(next);
      const at = CHANNEL_FILE.exec(file)?.[1];
      out = rewrite(text, (get, set, js) => {
        const fix = (p: (string | number)[]) => set(p, fileRef(get(p), dir, nextDir));
        if (js["extends"] !== undefined) fix(["extends"]);
        const proc = (js["process"] ?? {}) as Record<string, unknown>;
        if (proc["prompt"] !== undefined) fix(["process", "prompt"]);
        if (proc["script"] !== undefined) fix(["process", "script"]);
        if (Array.isArray(proc["policy"])) proc["policy"].forEach((_, i) => fix(["process", "policy", i]));
        // Channel references resolve from the channel that declares them; a base's are left to the server's check.
        if (at === undefined) return;
        const ch = (p: (string | number)[]) => set(p, channelRef(get(p), at, mapPath(at)));
        if ((proc["on_error"] as Record<string, unknown> | undefined)?.["channel"] !== undefined) ch(["process", "on_error", "channel"]);
        for (const [name, exit] of Object.entries((proc["exits"] ?? {}) as Record<string, { create?: unknown[] }>)) {
          (exit?.create ?? []).forEach((_, i) => ch(["process", "exits", name, "create", i, "channel"]));
        }
      });
    } else if (file === "ops/installation.yaml") {
      out = rewrite(text, (get, set, js) => {
        for (const key of ["resolver", "leads"]) if (js[key] !== undefined) set([key], channelRef(get([key]), "", ""));
      });
    } else if (file === "people/teams.yaml") {
      out = rewrite(text, (get, set, js) => {
        for (const [name, t] of Object.entries((js["teams"] ?? {}) as Record<string, { owner_channel?: unknown }>)) {
          if (t?.owner_channel !== undefined) set(["teams", name, "owner_channel"], channelRef(get(["teams", name, "owner_channel"]), "", ""));
        }
      });
    } else if (yaml && file.startsWith("telemetry/")) {
      out = rewrite(text, (get, set, js) => {
        if (js["issues_channel"] !== undefined) set(["issues_channel"], channelRef(get(["issues_channel"]), "", ""));
      });
    } else if (yaml && file.startsWith("ops/email/")) {
      // The routing table (ADR 0021): each route's channel and the catch-all's, which may be written `#path`.
      out = rewrite(text, (get, set, js) => {
        const route = (p: (string | number)[]) => {
          const ref = get(p);
          if (typeof ref !== "string") return;
          const hash = ref.startsWith("#");
          const to = channelRef(hash ? ref.slice(1) : ref, "", "");
          set(p, hash ? `#${to as string}` : to);
        };
        if (Array.isArray(js["routes"])) js["routes"].forEach((_, i) => route(["routes", i, "channel"]));
        route(typeof js["catch_all"] === "string" ? ["catch_all"] : ["catch_all", "channel"]);
      });
    }
    if (next !== file) { changes[file] = null; changes[next] = out; }
    else if (out !== text) changes[file] = out;
  }
  const unchanged = new Set([`channels/${from}/`, `channels/${dest}/`]);
  if (parent) unchanged.add(`channels/${parent}/channel.yaml`);
  for (const file of Object.keys(files)) if (file.startsWith(`channels/${from}/`) && CHANNEL_FILE.test(file)) {
    for (const base of bases(files, file)) if (!base.startsWith(`channels/${from}/`)) unchanged.add(base);
  }
  return { path: dest, changes, channels: [...channelPaths].filter((p) => mapPath(p) !== p).length, unchanged: [...unchanged] };
}

/** The `_*.yaml` bases a channel file extends, nearest first, as far as they can be read. */
function bases(files: Readonly<Record<string, string>>, file: string): string[] {
  const out: string[] = [];
  for (let at = file; ;) {
    let ext: unknown;
    try { ext = (parse(files[at] ?? "") as Record<string, unknown> | null)?.["extends"]; } catch { break; }
    if (typeof ext !== "string") break;
    let next: string;
    try { next = joinPath(dirname(at), ext); } catch { break; }
    if (next === file || out.includes(next)) break;
    out.push(next);
    at = next;
  }
  return out;
}
